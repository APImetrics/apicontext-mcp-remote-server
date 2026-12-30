import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compile, CompileError } from "../scripts/compile";

const ROOT = join(__dirname, "..");
const specText = readFileSync(join(ROOT, "sources", "apimetrics.qc.openapi.json"), "utf8");
const allowlist: string[] = JSON.parse(readFileSync(join(ROOT, "sources", "read-only-operations.json"), "utf8")).operations;

const HEADER = `arazzo: 1.0.1
info: { title: t, version: 1.0.0 }
sourceDescriptions: [{ name: api, url: ./spec.json, type: openapi }]
workflows:
`;

/** Compile one inline workflow document; return the thrown errors (or []). */
function errorsFor(workflowYaml: string, list = allowlist): string[] {
  try {
    compile({ specText, readOnlyAllowlist: list, documents: [{ file: "workflows/x.arazzo.yaml", text: HEADER + workflowYaml }] });
    return [];
  } catch (e) {
    if (e instanceof CompileError) return e.errors;
    throw e;
  }
}

const GOOD_STEP = `      - stepId: s1
        operationId: get-monitor
        parameters: [{ name: monitor_id, in: path, value: $inputs.id }]
        outputs: { m: $response.body }
`;
const wf = (body: string, extra = "") => `  - workflowId: w
    summary: W
    inputs: { type: object, required: [id], properties: { id: { type: string } } }
    steps:
${body}${extra}`;

describe("compile — repository workflows", () => {
  const documents = readdirSync(join(ROOT, "workflows"))
    .filter((f) => f.endsWith(".arazzo.yaml"))
    .map((f) => ({ file: `workflows/${f}`, text: readFileSync(join(ROOT, "workflows", f), "utf8") }));

  it("compiles every repository workflow with the expected read-only/destructive split", () => {
    const { manifest } = compile({ specText, readOnlyAllowlist: allowlist, documents });
    expect(manifest.workflows.map((w) => w.workflowId)).toEqual([
      "api_performance_overview",
      "brand_market_monitoring_setup",
      "browser_performance_overview",
      "find_monitoring_resources",
      "monitor_health",
      "project_inventory",
      "recent_failures",
      "regional_performance_evidence",
      "result_detail",
      "run_and_collect",
    ]);
    const writes = new Set(["run_and_collect"]);
    for (const wf of manifest.workflows) {
      const readOnly = !writes.has(wf.workflowId);
      expect(wf.annotations, wf.workflowId).toMatchObject({ readOnlyHint: readOnly, destructiveHint: !readOnly });
      if (readOnly) {
        for (const s of wf.steps) expect(s.method === "GET" || allowlist.includes(s.operationId), `${wf.workflowId}/${s.stepId}`).toBe(true);
      }
    }
    const run = manifest.workflows.find((w) => w.workflowId === "run_and_collect")!;
    expect(run.steps.map((s) => [s.operationId, s.method])).toEqual([["run-monitor", "POST"], ["get-result", "GET"]]);
    expect(run.steps[1].onFailure[0]).toMatchObject({ type: "retry", stepId: "collect", retryAfter: 3, retryLimit: 20 });
  });

  it("keeps the planner to inventory reads only", () => {
    const { manifest } = compile({ specText, readOnlyAllowlist: allowlist, documents });
    const planner = manifest.workflows.find((w) => w.workflowId === "brand_market_monitoring_setup")!;
    expect(planner.steps.map((s) => [s.operationId, s.method, s.pathTemplate])).toEqual([
      ["list-monitors", "GET", "/api/3/monitors/"],
      ["list-workflows", "GET", "/api/2/workflows/"],
      ["list-schedules", "GET", "/api/3/schedules/"],
      ["list-agents-for-project", "GET", "/api/3/project/agents"],
    ]);
    expect(planner.steps.slice(0, 3).every((s) => s.pagination?.cursorParameter === "cursor")).toBe(true);
    expect(planner.inputs.additionalProperties).toBe(false);
  });

  it("records optional inputs so absent ones can be omitted", () => {
    const { manifest } = compile({ specText, readOnlyAllowlist: allowlist, documents });
    const api = manifest.workflows.find((w) => w.workflowId === "api_performance_overview")!;
    expect(api.optionalInputs).toEqual(["from", "group_by", "interval", "lastMinutes", "locationIds", "to"]);
    expect(api.derived.window).toEqual({
      name: "timeWindow",
      args: {
        from: "$inputs.from",
        to: "$inputs.to",
        lastMinutes: "$inputs.lastMinutes",
        interval: "$inputs.interval",
        groupBy: "$inputs.group_by",
        defaultGroupBy: ["monitor", "location"],
        locations: "$inputs.locationIds",
      },
    });
    const regional = manifest.workflows.find((w) => w.workflowId === "regional_performance_evidence")!;
    expect(regional.optionalInputs).toEqual(["from", "lastMinutes", "to"]); // measure/minSamples have defaults
  });

  it("compiles monitor_health into a read-only, two-step tool", () => {
    const { manifest, operations } = compile({ specText, readOnlyAllowlist: allowlist, documents });
    const mh = manifest.workflows.find((w) => w.workflowId === "monitor_health")!;
    expect(mh.steps.map((s) => [s.operationId, s.method, s.pathTemplate])).toEqual([
      ["get-monitor", "GET", "/api/3/monitors/{monitor_id}"],
      ["query-api-monitor-performance", "POST", "/api/3/monitors/api/{monitor_id}/stats/performance"],
    ]);
    expect(mh.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true });
    expect(mh.projectScoped).toBe(true);
    expect(mh.workflowVersion).toMatch(/^0\.1\.0\+[0-9a-f]{12}$/);
    expect(manifest.specVersion).toMatch(/\+[0-9a-f]{12}$/);
    expect(operations.length).toBeGreaterThan(300);
  });

  it("marks the same workflow destructive when its POST is not allowlisted", () => {
    const { manifest } = compile({ specText, readOnlyAllowlist: [], documents });
    expect(manifest.workflows.find((w) => w.workflowId === "monitor_health")!.annotations.destructiveHint).toBe(true);
  });

  it("adds a new tool from YAML alone (recipe check)", () => {
    const { manifest } = compile({
      specText,
      readOnlyAllowlist: allowlist,
      documents: [
        {
          file: "workflows/run.arazzo.yaml",
          text:
            HEADER +
            `  - workflowId: run_now
    summary: Run a monitor now
    inputs: { type: object, required: [id], properties: { id: { type: string } } }
    steps:
      - stepId: run
        operationId: run-monitor
        parameters: [{ name: monitor_id, in: path, value: $inputs.id }]
        requestBody: { payload: {} }
        outputs: { resultId: $response.body#/result_id }
    outputs: { resultId: $steps.run.outputs.resultId }
`,
        },
      ],
    });
    expect(manifest.workflows[0]).toMatchObject({
      workflowId: "run_now",
      annotations: { readOnlyHint: false, destructiveHint: true },
    });
  });
});

describe("compile — fails closed with file › workflow › step › reason", () => {
  const cases: [string, string, RegExp][] = [
    ["unknown operationId", wf(GOOD_STEP.replace("get-monitor", "no-such-op")), /x\.arazzo\.yaml › w › s1: operationId "no-such-op" is not in the pinned OpenAPI spec/],
    ["operationPath steps", wf(`      - stepId: s1\n        operationPath: "{$sourceDescriptions.api.url}#/paths/x"\n`), /w › s1: "operationPath" steps are not supported/],
    ["unknown transform", wf(GOOD_STEP, `    x-apicontext-transforms: { n: { name: eval, args: {} } }\n`), /unknown transform "eval"/],
    ["undeclared input", wf(GOOD_STEP.replace("$inputs.id", "$inputs.nope")), /references undeclared input "nope"/],
    ["$response in a parameter", wf(GOOD_STEP.replace("$inputs.id", "$response.body#/id")), /may only be used in success criteria and step outputs/],
    ["binding the project header", wf(GOOD_STEP.replace("parameters: [", "parameters: [{ name: apimetrics-project-id, in: header, value: x }, ")), /is set by the session/],
    ["unbound required path parameter", wf(`      - stepId: s1\n        operationId: get-monitor\n`), /required path parameter "monitor_id" of get-monitor is not bound/],
    ["reserved tool name", wf(GOOD_STEP).replace("workflowId: w", "workflowId: whoami"), /reserved by a built-in tool/],
    ["forward step reference", wf(GOOD_STEP.replace("$inputs.id", "$steps.s2.outputs.m") + GOOD_STEP.replace("s1", "s2")), /does not run before this step/],
    ["undeclared step output", wf(GOOD_STEP, `    outputs: { x: $steps.s1.outputs.missing }\n`), /does not declare/],
    ["limit above the ceiling", wf(GOOD_STEP, `    x-apicontext-limits: { workflowTimeoutMs: 999999 }\n`), /exceeds the ceiling/],
    ["unknown extension", wf(GOOD_STEP, `    x-something: 1\n`), /unsupported workflow field "x-something"/],
    ["regex criteria", wf(GOOD_STEP + `        successCriteria: [{ condition: "^2", type: regex }]\n`), /"regex" criteria are not supported/],
    ["retry in onSuccess", wf(GOOD_STEP + `        onSuccess: [{ type: retry }]\n`), /action type "retry" is not allowed here/],
    ["unsupported expression root", wf(GOOD_STEP.replace("$inputs.id", "$request.header.x")), /unsupported expression root "\$request"/],
    ["body on a GET", wf(GOOD_STEP + `        requestBody: { payload: {} }\n`), /does not accept a request body/],
  ];

  it.each(cases)("rejects %s", (_name, yaml, expected) => {
    const errors = errorsFor(yaml);
    expect(errors.some((e) => expected.test(e)), `errors were:\n${errors.join("\n")}`).toBe(true);
  });

  it("rejects a stale allowlist entry", () => {
    expect(errorsFor(wf(GOOD_STEP), [...allowlist, "not-a-real-op"])).toContain(
      'read-only allowlist: operationId "not-a-real-op" is not in the OpenAPI spec',
    );
  });

  it("reports every error, not just the first", () => {
    const errors = errorsFor(wf(GOOD_STEP.replace("$inputs.id", "$inputs.nope"), `    x-bogus: 1\n`));
    expect(errors.length).toBeGreaterThanOrEqual(2);
  });
});

describe("compile — duplicate operationIds", () => {
  it("resolves duplicates to the sole non-deprecated /api/3 route", () => {
    const { manifest, operations } = compile({
      specText,
      readOnlyAllowlist: allowlist,
      documents: [
        {
          file: "workflows/s.arazzo.yaml",
          text: HEADER + `  - workflowId: s\n    summary: S\n    steps:\n      - stepId: one\n        operationId: get-schedule\n        parameters: [{ name: schedule_id, value: abc }]\n`,
        },
      ],
    });
    expect(manifest.workflows[0].steps[0]).toMatchObject({ method: "GET", pathTemplate: "/api/3/schedules/{schedule_id}" });
    expect(operations.find((o) => o.operationId === "create-schedule")).toMatchObject({ path: "/api/3/schedules/" });
    expect(operations.find((o) => o.operationId === "get-result-content")?.ambiguous?.paths).toHaveLength(2);
  });

  it("fails when a referenced duplicate stays ambiguous", () => {
    const errors = errorsFor(wf(`      - stepId: s1\n        operationId: get-result-content\n`));
    expect(errors.some((e) => /w › s1: operationId "get-result-content" is ambiguous \(GET \/api\/3/.test(e)), errors.join("\n")).toBe(true);
  });

  it("fails on ambiguity in a spec where neither duplicate is deprecated", () => {
    const tiny = JSON.stringify({
      openapi: "3.1.0",
      info: { version: "t" },
      paths: { "/a": { get: { operationId: "dup" } }, "/b": { get: { operationId: "dup" } } },
    });
    expect(() =>
      compile({ specText: tiny, readOnlyAllowlist: [], documents: [{ file: "x", text: HEADER + `  - workflowId: w\n    summary: W\n    steps:\n      - stepId: s\n        operationId: dup\n` }] }),
    ).toThrow(/ambiguous \(GET \/a, GET \/b\)/);
  });
});

describe("compile — recursive input schemas and pagination", () => {
  const withInputs = (inputs: string) =>
    `  - workflowId: w\n    summary: W\n    inputs:\n${inputs}\n    steps:\n${GOOD_STEP.replace("$inputs.id", "abc")}`;

  it.each([
    ["oneOf in a nested property", `      type: object\n      properties:\n        a: { type: object, properties: { b: { type: string, oneOf: [] } } }`, /inputs\.a\.b: unsupported schema keyword "oneOf"/],
    ["array without items", `      type: object\n      properties:\n        a: { type: array }`, /inputs\.a: arrays must declare items/],
    ["invalid pattern", `      type: object\n      properties:\n        a: { type: string, pattern: "(" }`, /pattern is not a valid regular expression/],
    ["type-inappropriate keyword", `      type: object\n      properties:\n        a: { type: string, minItems: 1 }`, /unsupported schema keyword "minItems" for type string/],
    ["undeclared nested required", `      type: object\n      properties:\n        a: { type: object, required: [z], properties: {} }`, /required property "z" is not declared/],
  ])("rejects %s", (_n, inputs, expected) => {
    const errors = errorsFor(withInputs(inputs));
    expect(errors.some((e) => expected.test(e)), errors.join("\n")).toBe(true);
  });

  const LIST = (pag: string, extraParams = "") =>
    wf(`      - stepId: s1\n        operationId: list-monitors\n${extraParams}        x-apicontext-pagination: ${pag}\n`);
  const GOOD_PAG = "{ itemsPointer: /data, nextCursorPointer: /meta/next_cursor, cursorParameter: cursor, maxPages: 5, maxItems: 100 }";

  it("accepts a valid pagination extension", () => {
    expect(errorsFor(LIST(GOOD_PAG))).toEqual([]);
  });

  it.each([
    ["on a POST operation", wf(GOOD_STEP.replace("get-monitor", "query-api-monitor-performance") + `        requestBody: { payload: { from: a, to: b } }\n        x-apicontext-pagination: ${GOOD_PAG}\n`), /only allowed on GET operations/],
    ["with an undeclared cursor parameter", LIST(GOOD_PAG.replace("cursorParameter: cursor", "cursorParameter: page")), /has no query parameter "page"/],
    ["when the step binds the cursor itself", LIST(GOOD_PAG, "        parameters: [{ name: cursor, in: query, value: x }]\n"), /must not bind "cursor"/],
    ["above the page ceiling", LIST(GOOD_PAG.replace("maxPages: 5", "maxPages: 500")), /maxPages must be an integer from 1 to 50/],
    ["with a bad pointer", LIST(GOOD_PAG.replace("itemsPointer: /data", "itemsPointer: data")), /itemsPointer must be a JSON pointer/],
  ])("rejects pagination %s", (_n, yaml, expected) => {
    const errors = errorsFor(yaml);
    expect(errors.some((e) => expected.test(e)), errors.join("\n")).toBe(true);
  });
});

describe("compile — derived inputs", () => {
  const withDerived = (block: string, stepValue = "$derived.window.from") =>
    `  - workflowId: w
    summary: W
    inputs: { type: object, properties: { id: { type: string }, lastMinutes: { type: integer } } }
${block}    steps:
      - stepId: s1
        operationId: get-monitor
        parameters: [{ name: monitor_id, in: path, value: ${stepValue} }]
`;
  const GOOD = `    x-apicontext-derived-inputs:
      window: { name: timeWindow, args: { lastMinutes: $inputs.lastMinutes } }
`;

  it("accepts a valid derivation and lets steps reference it", () => {
    expect(errorsFor(withDerived(GOOD))).toEqual([]);
  });

  it.each([
    ["an unknown derivation", withDerived(`    x-apicontext-derived-inputs:\n      window: { name: nowPlusEval, args: {} }\n`), /unknown derivation "nowPlusEval"/],
    ["an undeclared derived key", withDerived(GOOD, "$derived.nope.from"), /references undeclared derived input "nope"/],
    ["a derivation arg that is not an input", withDerived(`    x-apicontext-derived-inputs:\n      window: { name: timeWindow, args: { lastMinutes: $steps.s1.outputs.x } }\n`), /may only reference \$inputs/],
    ["an unknown derivation argument", withDerived(`    x-apicontext-derived-inputs:\n      window: { name: timeWindow, args: { minutes: 5 } }\n`), /unknown argument "minutes"/],
  ])("rejects %s", (_n, yaml, expected) => {
    const errors = errorsFor(yaml);
    expect(errors.some((e) => expected.test(e)), errors.join("\n")).toBe(true);
  });
});
