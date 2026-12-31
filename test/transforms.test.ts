import { describe, expect, it } from "vitest";
import { buildRegionalEvidence, normalizePerformanceGroups } from "../src/arazzo/transforms/performance";
import { inventorySummary } from "../src/arazzo/transforms/inventorySummary";
import { toZod } from "../src/mcp/schema";
import { findResources } from "../src/arazzo/transforms/findResources";
import { summarizeRunOutcome } from "../src/arazzo/transforms/runOutcome";
import { summarizeFailures } from "../src/arazzo/transforms/failures";
import { summarizeResultDetail } from "../src/arazzo/transforms/resultDetail";
import { DERIVATIONS } from "../src/arazzo/derived/registry";
import { z } from "zod";

const group = (locationId: string | null, sample_count: number, pass_count: number, metrics: Record<string, any>) => ({
  key: locationId ? { location_id: locationId } : {},
  sample_count,
  pass_count,
  top_location_id: locationId,
  metrics,
});

describe("normalizePerformanceGroups", () => {
  it("normalizes rows, drops unknown metrics and guards zero samples", () => {
    const rows = normalizePerformanceGroups({
      kind: "api",
      results: [
        group("b", 0, 0, { total: { sample_count: 0, mean: null } }),
        group("a", 100, 97, { total: { sample_count: 100, mean: 250, p50: 200, p90: 400 }, lcp: { mean: 1 } }),
      ],
    });
    expect(rows.map((r) => r.groupKey.locationId)).toEqual(["a", "b"]);
    expect(rows[0]).toEqual({
      groupKey: { locationId: "a" },
      sampleCount: 100,
      passCount: 97,
      availability: 0.97,
      metrics: { total: { sampleCount: 100, mean: 250, p50: 200, p90: 400, p95: null, p99: null } },
    });
    expect(rows[1].availability).toBeNull();
    expect(rows[1].metrics.total.mean).toBeNull();
  });

  it("rejects malformed input", () => {
    expect(() => normalizePerformanceGroups({ kind: "api", results: {} })).toThrow(/must be an array/);
    expect(() => normalizePerformanceGroups({ kind: "mcp", results: [] })).toThrow(/kind/);
  });
});

describe("buildRegionalEvidence", () => {
  const api = [
    group("base", 120, 120, { total: { sample_count: 120, p50: 200 }, dns: { sample_count: 120, p50: 0 } }),
    group("tokyo", 10, 9, { total: { sample_count: 10, p50: 300 }, dns: { sample_count: 10, p50: 5 } }),
  ];

  it("computes baseline-relative deltas with quality flags", () => {
    const ev = buildRegionalEvidence({ apiResults: api, browserResults: [], baselineLocationId: "base", locationIds: ["base", "tokyo", "sydney"] });
    const [base, tokyo, sydney] = ev.api.locations;
    expect(base).toMatchObject({ isBaseline: true, metrics: { total: { value: 200, baseline: 200, delta: 0, deltaPct: 0 } } });
    expect(tokyo.metrics.total).toEqual({ value: 300, baseline: 200, delta: 100, deltaPct: 50 });
    expect(tokyo.availabilityDelta).toBe(-0.1);
    expect(tokyo.quality).toContain("LOW_SAMPLE");
    // Division by a zero baseline yields no percentage, and is flagged.
    expect(tokyo.metrics.dns).toEqual({ value: 5, baseline: 0, delta: 5, deltaPct: null });
    expect(tokyo.quality).toContain("ZERO_BASELINE:dns");
    expect(sydney).toMatchObject({ sampleCount: 0, quality: ["NO_DATA"], metrics: { total: { value: null, delta: null } } });
    expect(ev.note).toMatch(/No statistical significance/);
  });

  it("handles an absent baseline and a baseline outside the set", () => {
    const ev = buildRegionalEvidence({ apiResults: api, browserResults: [], baselineLocationId: "paris", locationIds: ["base", "tokyo"] });
    expect(ev.quality).toContain("BASELINE_NOT_IN_LOCATIONS");
    expect(ev.api.quality).toEqual(["NO_BASELINE_DATA"]);
    expect(ev.api.locations.every((l) => Object.values(l.metrics).every((m) => m.delta === null))).toBe(true);
    expect(ev.browser.locations.every((l) => l.quality.includes("NO_DATA"))).toBe(true);
  });
});

describe("inventorySummary", () => {
  it("counts resources, monitor types and agents; tolerates empties", () => {
    const s = inventorySummary({
      monitors: [{ meta: { monitor_type: "api" } }, { meta: { monitor_type: "www" } }, { meta: {} }],
      workflows: [{}],
      schedules: [],
      agents: { agents: { a: { agent: { country: "fr" }, agent_type: "www" }, b: { agent: {} } } },
    });
    expect(s).toEqual({
      monitors: { total: 3, byType: { api: 2, www: 1 } },
      workflows: { total: 1 },
      schedules: { total: 0 },
      agents: { total: 2, byType: { api: 1, www: 1 }, byCountry: { FR: 1, unknown: 1 } },
    });
  });
});

describe("toZod (recursive MCP schemas)", () => {
  const schema = {
    type: "object" as const,
    additionalProperties: false,
    required: ["markets"],
    properties: {
      markets: {
        type: "array" as const,
        minItems: 1,
        items: {
          type: "object" as const,
          additionalProperties: false,
          required: ["key", "channels"],
          properties: {
            key: { type: "string" as const, pattern: "^[a-z_]+$" },
            channels: { type: "array" as const, uniqueItems: true, maxItems: 2, items: { type: "string" as const, enum: ["http", "browser"] } },
            weight: { type: "integer" as const, minimum: 1, maximum: 10, default: 5 },
          },
        },
      },
    },
  };

  it("retains nested constraints, array enums and defaults in the published JSON Schema", () => {
    const json = z.toJSONSchema(toZod(schema), { io: "input" }) as any;
    const item = json.properties.markets.items;
    expect(json.additionalProperties).toBe(false);
    expect(json.properties.markets.minItems).toBe(1);
    expect(item.additionalProperties).toBe(false);
    expect(item.properties.key.pattern).toBe("^[a-z_]+$");
    expect(item.properties.channels).toMatchObject({ uniqueItems: true, maxItems: 2, items: { enum: ["http", "browser"] } });
    expect(item.properties.weight).toMatchObject({ minimum: 1, maximum: 10, default: 5 });
  });

  it("enforces them at parse time", () => {
    const t = toZod(schema);
    expect(t.safeParse({ markets: [{ key: "fr", channels: ["http"] }] }).success).toBe(true);
    expect(t.safeParse({ markets: [{ key: "FR", channels: ["http"] }] }).success).toBe(false);
    expect(t.safeParse({ markets: [{ key: "fr", channels: ["http", "http"] }] }).success).toBe(false);
    expect(t.safeParse({ markets: [{ key: "fr", channels: ["ftp"] }] }).success).toBe(false);
    expect(t.safeParse({ markets: [{ key: "fr", channels: [], secret: "x" }] }).success).toBe(false);
    expect(t.safeParse({ markets: [] }).success).toBe(false);
  });
});

describe("findResources", () => {
  const monitors = [
    { id: "m1", meta: { monitor_type: "api", name: "Checkout API", tags: ["prod"] }, request: { url: "https://EX.com/api/", method: "GET" } },
    { id: "m2", meta: { monitor_type: "www", name: "Home page", tags: [] }, setup: { url: "https://ex.com" } },
  ];
  const workflows = [{ id: "w1", meta: { name: "Journey" }, workflow: { call_ids: ["m1"] } }];
  const schedules = [{ meta: { id: "s1", name: "Every 5" }, schedule: { frequency: 300, target_ids: ["m1", "w1"], regions: ["all"], locations: [] } }];

  it("matches by url (normalized) and reports membership", () => {
    const r = findResources({ monitors, workflows, schedules, filters: { url: "https://ex.com/api" } });
    expect(r.total).toBe(1);
    expect(r.matches[0]).toMatchObject({
      id: "m1",
      schedules: [{ id: "s1", frequency: 300 }, { id: "s1", frequency: 300, viaWorkflowId: "w1" }],
      workflows: [{ id: "w1" }],
    });
  });

  it("lists the schedules a monitor inherits from its workflows, once per route", () => {
    const schedule = (id: string, target_ids: string[]) => ({
      meta: { id, name: `Schedule ${id}` },
      schedule: { frequency: 600, target_ids, regions: ["all"], locations: ["l1"] },
    });
    const entry = (id: string) => ({ id, name: `Schedule ${id}`, frequency: 600, regions: ["all"], locations: ["l1"] });
    const via = { viaWorkflowId: "w1", viaWorkflowName: "Journey" };
    const find = (id: string, list: unknown[], flows: unknown[] = workflows) =>
      findResources({ monitors, workflows: flows, schedules: list, filters: { ids: [id] } }).matches[0].schedules;

    // Only through the workflow, both ways, and only directly.
    expect(find("m1", [schedule("s1", ["w1"])])).toEqual([{ ...entry("s1"), ...via }]);
    expect(find("m1", [schedule("s1", ["m1", "w1"])])).toEqual([entry("s1"), { ...entry("s1"), ...via }]);
    expect(find("m1", [schedule("s1", ["m1"])])).toEqual([entry("s1")]);
    // Every containing workflow counts.
    const second = { id: "w2", meta: { name: "Checkout" }, workflow: { call_ids: ["m2", "m1"] } };
    expect(find("m1", [schedule("s1", ["w1", "w2"])], [...workflows, second])).toEqual([
      { ...entry("s1"), ...via },
      { ...entry("s1"), viaWorkflowId: "w2", viaWorkflowName: "Checkout" },
    ]);
    // The workflow's own entry is direct, and a monitor outside it inherits nothing.
    expect(find("w1", [schedule("s1", ["w1"])])).toEqual([entry("s1")]);
    expect(find("m2", [schedule("s1", ["w1"])])).toEqual([]);
  });

  it("filters by type/tag/ids and truncates to limit", () => {
    expect(findResources({ monitors, workflows, schedules, filters: { type: "schedule" } }).matches[0]).toMatchObject({ id: "s1", targetIds: ["m1", "w1"] });
    expect(findResources({ monitors, workflows, schedules, filters: { tag: "prod" } }).matches.map((m) => m.id)).toEqual(["m1"]);
    expect(findResources({ monitors, workflows, schedules, filters: { ids: ["w1", "m2"] } }).matches.map((m) => m.id)).toEqual(["w1", "m2"]); // sorted by kind
    const r = findResources({ monitors, workflows, schedules, filters: { query: "e", limit: 1 } });
    expect(r).toMatchObject({ truncated: true, total: 4 });
    expect(r.matches).toHaveLength(1);
  });

  it("refuses an empty filter", () => {
    expect(() => findResources({ monitors, workflows, schedules, filters: {} })).toThrow(/at least one/);
  });
});

describe("summarizeRunOutcome", () => {
  it("treats PASS and SLOW as passed and tolerates missing fields", () => {
    expect(summarizeRunOutcome({ resultId: "r", meta: { result_category: "slow", result: "OK" } })).toMatchObject({ passed: true, category: "SLOW" });
    expect(summarizeRunOutcome({ resultId: "r", meta: { result_category: "FAIL" } })).toMatchObject({ passed: false, result: null, locationId: null });
    expect(summarizeRunOutcome({ resultId: "r", meta: {} }).passed).toBeNull();
  });
});

describe("timeWindow derivation", () => {
  const now = () => new Date("2026-10-10T08:00:30.500Z");
  const tw = DERIVATIONS.get("timeWindow")!;
  it("resolves lastMinutes against the clock, floored to the second", () => {
    expect(tw.derive({ lastMinutes: 60 }, { now })).toEqual({ from: "2026-10-10T07:00:30.000Z", to: "2026-10-10T08:00:30.000Z", minutes: 60 });
  });
  it("normalizes absolute windows and uses a declared default", () => {
    expect(tw.derive({ from: "2026-10-01T00:00:00Z", to: "2026-10-02T00:00:00Z" }, { now })).toMatchObject({ minutes: 1440 });
    expect(tw.derive({ defaultLastMinutes: 15 }, { now })).toMatchObject({ minutes: 15 });
  });
  it.each([
    [{}, /time window is required/],
    [{ lastMinutes: 5, from: "2026-10-01T00:00:00Z", to: "2026-10-02T00:00:00Z" }, /not both/],
    [{ from: "2026-10-02T00:00:00Z", to: "2026-10-01T00:00:00Z" }, /earlier than/],
    [{ from: "2026-10-01T00:00:00Z" }, /Both from and to/],
    [{ from: "yesterday", to: "2026-10-02T00:00:00Z" }, /not a valid ISO 8601/],
    [{ lastMinutes: 999999 }, /at most/],
    [{ from: "2026-01-01T00:00:00Z", to: "2026-03-01T00:00:00Z" }, /at most 31 days/],
  ])("rejects %j", (args, expected) => {
    expect(() => tw.derive(args as any, { now })).toThrow(expected);
  });
});

describe("summarizeFailures", () => {
  it("handles empty input", () => {
    const r = summarizeFailures({ failures: [], warnings: [], window: { minutes: 60 } });
    expect(r.totals).toEqual({ fail: 0, warning: 0, monitorsAffected: 0, locationsAffected: 0 });
    expect(r.note).toMatch(/No failing results/);
  });
  it("orders by failures and respects limit", () => {
    const f = (call: string, id: string) => ({ id, meta: { call_id: call, location_id: "l1", start_time: "t", result_category: "FAIL" } });
    const r = summarizeFailures({ failures: [f("a", "1"), f("b", "2"), f("b", "3")], warnings: [], limit: 1 });
    expect(r.monitors.map((m) => m.callId)).toEqual(["b"]);
    expect(r.truncated).toBe(true);
  });

  const result = (call: string, id?: string) => ({ ...(id ? { id } : {}), meta: { call_id: call, start_time: "t" } });
  const WITH_SAMPLES =
    "Use result_detail with a sampleResultId or sampleWarningResultId for evidence, and find_monitoring_resources with ids for names and schedules.";
  const WITHOUT_SAMPLES = "Use find_monitoring_resources with ids for names and schedules.";

  it("samples up to 3 warning results separately from failures", () => {
    const warnings = ["w1", "w2", "w3", "w4"].map((id) => result("a", id));
    const warningOnly = summarizeFailures({ failures: [], warnings });
    expect(warningOnly.monitors[0]).toMatchObject({ warningCount: 4, sampleResultIds: [], sampleWarningResultIds: ["w1", "w2", "w3"] });
    expect(warningOnly.note).toBe(WITH_SAMPLES);

    const failures = ["f1", "f2", "f3", "f4"].map((id) => result("a", id));
    const both = summarizeFailures({ failures, warnings });
    expect(both.monitors[0]).toMatchObject({ sampleResultIds: ["f1", "f2", "f3"], sampleWarningResultIds: ["w1", "w2", "w3"] });
    const failOnly = summarizeFailures({ failures, warnings, includeWarnings: false });
    expect(failOnly.monitors[0]).toMatchObject({ sampleResultIds: ["f1", "f2", "f3"], sampleWarningResultIds: [] });
    expect(failOnly.note).toBe(WITH_SAMPLES);
  });

  it("does not point to samples when no returned monitor has one", () => {
    const noIds = summarizeFailures({ failures: [result("a")], warnings: [result("b")] });
    expect(noIds.monitors.map((m) => [m.sampleResultIds, m.sampleWarningResultIds])).toEqual([[[], []], [[], []]]);
    expect(noIds.note).toBe(WITHOUT_SAMPLES);
    // The only sample belongs to a monitor beyond the limit.
    const cut = summarizeFailures({ failures: [result("a")], warnings: [result("b", "w1")], limit: 1 });
    expect(cut.monitors.map((m) => m.callId)).toEqual(["a"]);
    expect(cut.note).toBe(WITHOUT_SAMPLES);
    expect(summarizeFailures({ failures: [], warnings: [] }).note).toBe("No failing results in this window.");
  });
});

describe("summarizeResultDetail", () => {
  it("bounds and redacts messages", () => {
    const long = "x".repeat(500);
    const d = summarizeResultDetail({ result: { id: "r", meta: {}, messages: [long, "api_key=abc", ...Array(30).fill("m")] } });
    expect(d.messages).toHaveLength(20);
    expect(d.messages[0].length).toBe(201);
    expect(d.messages).not.toContain("api_key=abc");
    expect(d.passed).toBeNull();
    expect(d.failure).toBeNull();
  });

  // Shapes taken from real get-result?mode=full responses.
  const connectTimeout = {
    id: "r1",
    meta: {
      result_category: "FAIL",
      result: "CONNECTION_ERROR",
      http_code: 0,
      url: "http://203.0.113.25/core/recv",
      source_ip: "198.51.100.7",
      dest_ip: "",
      dest_port: 0,
      fatal_messages: ["We could not connect to the API."],
      log_messages: [
        "Added 203.0.113.25:80:203.0.113.25 to DNS cache\n",
        "Hostname 203.0.113.25 was found in DNS cache\n",
        "  Trying 203.0.113.25:80...\n",
        "Connection timed out after 30001 milliseconds\n",
        "Closing connection\n",
      ],
      messages: [
        "Queued at 2026-11-17 15:45:54.447365+00:00 UTC",
        "Calling GET /core/recv",
        "Checking for connection issue...",
        "... no problem found.",
        "Operation timeout. The specified time-out period was reached according to the conditions.",
        "We could not connect to the API.",
        "Connection timed out after 30001 milliseconds",
      ],
    },
    timing: { dns: 0.035, tcp: null, handshake: null, total: 30001.58 },
  };

  it("keeps fatal messages, the full message list and the agent log", () => {
    const d = summarizeResultDetail({ result: connectTimeout });
    expect(d.fatalMessages).toEqual(["We could not connect to the API."]);
    expect(d.messages).toHaveLength(7);
    expect(d.messages.at(-1)).toBe("Connection timed out after 30001 milliseconds");
    expect(d.log).toContain("Trying 203.0.113.25:80...");
  });

  it("classifies a TCP connect timeout and recovers the target from the log", () => {
    const d = summarizeResultDetail({ result: connectTimeout });
    expect(d.failure).toEqual({ stage: "connect", reason: "timeout", evidence: "Connection timed out after 30001 milliseconds" });
    expect(d.connection).toEqual({ sourceIp: "198.51.100.7", destIp: "203.0.113.25", destPort: 80, tlsVersion: null });
  });

  it("classifies a timeout after the connection opened as a TLS stall", () => {
    const d = summarizeResultDetail({
      result: {
        id: "r2",
        meta: {
          result_category: "FAIL",
          http_code: 0,
          url: "https://api.example.com/x",
          source_ip: "172.17.0.2",
          dest_ip: "203.0.113.148",
          dest_port: 443,
          log_messages: [
            "  Trying 203.0.113.148:443...\n",
            "Connected to api.example.com (203.0.113.148) port 443\n",
            "ALPN: curl offers http/1.1\n",
            "TLSv1.3 (OUT), TLS handshake, Client hello (1):\n",
            "Connection timed out after 60001 milliseconds\n",
          ],
        },
        timing: { tcp: null, handshake: null, total: 60001 },
      },
    });
    expect(d.failure).toMatchObject({ stage: "tls", reason: "timeout" });
    // A container address is not what the target's firewall sees.
    expect(d.connection).toEqual({ sourceIp: null, destIp: "203.0.113.148", destPort: 443, tlsVersion: null });
  });

  it("classifies DNS, refused and reset failures, and leaves HTTP responses unclassified", () => {
    const fail = (log: string[], url = "https://api.example.com/") =>
      summarizeResultDetail({ result: { meta: { result_category: "FAIL", http_code: 0, url, log_messages: log } } }).failure;
    expect(fail(["Could not resolve host: api.example.com"])).toMatchObject({ stage: "dns", reason: "resolve_failed" });
    expect(fail(["  Trying 203.0.113.1:443...", "connect to 203.0.113.1 port 443 failed: Connection refused"])).toMatchObject({ stage: "connect", reason: "refused" });
    expect(
      fail(["Connected to api.example.com (203.0.113.1) port 443", "SSL connection using TLSv1.3 / TLS_AES_256_GCM_SHA384", "Recv failure: Connection reset by peer"]),
    ).toMatchObject({ stage: "response", reason: "reset" });
    expect(fail(["Closing connection"])).toBeNull();
    expect(fail([], "https://api.example.com/")).toBeNull();
    const http = summarizeResultDetail({ result: { meta: { result_category: "FAIL", http_code: 503, log_messages: ["Connection timed out"] } } });
    expect(http.failure).toBeNull();
  });

  it("drops certificate and sensitive log lines and strips query strings", () => {
    const d = summarizeResultDetail({
      result: {
        meta: {
          url: "https://api.example.com/v1?api_key=abc",
          messages: ["Calling GET https://api.example.com/v1?key=abc"],
          log_messages: [
            "Server certificate:\n",
            " subject: CN=api.example.com\n",
            " issuer: C=US; O=Let's Encrypt; CN=R3\n",
            " expire date: Jan 19 14:54:27 2027 GMT\n",
            "  Certificate level 0: Public key type RSA (2048/112 Bits/secBits)\n",
            "Authorization header sent\n",
            "Issue another request to this URL: 'https://api.example.com/next?code=xyz'\n",
          ],
        },
      },
    });
    expect(d.url).toBe("https://api.example.com/v1");
    expect(d.messages).toEqual(["Calling GET https://api.example.com/v1"]);
    expect(d.log).toEqual(["Issue another request to this URL: 'https://api.example.com/next'"]);
  });

  const NOTE =
    "Request and response bodies, headers and certificates are intentionally omitted. " +
    "log is the agent's connection log; failure is inferred from it and is null when the result got an HTTP response or no failure pattern matched.";

  it("counts the sensitive and certificate lines it withholds, without showing any of them", () => {
    const d = summarizeResultDetail({
      result: {
        meta: {
          log_messages: [
            "Trying 203.0.113.1:443...\n",
            " subject: CN=madeup-host.example\n",
            "> Authorization: Bearer MADEUP-BEARER-1\n",
            "< set-cookie: sid=MADEUP-COOKIE-2; Path=/\n",
            "Closing connection\n",
          ],
        },
      },
    });
    expect(d.log).toEqual(["Trying 203.0.113.1:443...", "Closing connection"]);
    expect(d.withheld).toEqual({ sensitiveLines: 2, certificateLines: 1 });
    expect(d.note).toBe(`${NOTE} Withheld: 2 sensitive line(s) and 1 certificate line(s), so log and messages are not complete.`);
    expect(JSON.stringify(d)).not.toMatch(/madeup|bearer|authorization|cookie|sid=|subject/i);
  });

  it("counts sensitive messages and fatal messages too, including those past the length limits", () => {
    const d = summarizeResultDetail({
      result: {
        meta: {},
        messages: ["api_key=MADEUP-KEY-3", ...Array(30).fill("m"), "password: MADEUP-PASS-4"],
        fatal_messages: ["secret=MADEUP-SECRET-5"],
      },
    });
    expect(d.withheld).toEqual({ sensitiveLines: 3, certificateLines: 0 });
    expect(d.note).toMatch(/ Withheld: 3 sensitive line\(s\) and 0 certificate line\(s\), so log and messages are not complete\.$/);
    expect(JSON.stringify(d)).not.toMatch(/madeup|api_key|password|secret/i);
  });

  it("reports nothing withheld for a clean result, even when it is cut for length", () => {
    const long = Array.from({ length: 50 }, (_, i) => `line ${i}`);
    for (const meta of [{}, { messages: long, fatal_messages: long, log_messages: long }]) {
      const d = summarizeResultDetail({ result: { meta } });
      expect(d.withheld).toEqual({ sensitiveLines: 0, certificateLines: 0 });
      expect(d.note).toBe(NOTE);
    }
  });

  it("strips credentials from URLs, relative paths and curl auth lines", () => {
    const d = summarizeResultDetail({
      result: {
        meta: {
          url: "https://svc:pw@api.example.com/health",
          messages: ["Calling GET /oauth/cb?code=SECRET&state=1", "Is the server up? yes"],
          log_messages: ["Server auth using Basic with user 'svc'", "Proxy auth using Basic with user 'p'", "Trying 203.0.113.1:443..."],
        },
      },
    });
    expect(d.url).toBe("https://api.example.com/health");
    expect(d.messages).toEqual(["Calling GET /oauth/cb", "Is the server up? yes"]);
    expect(d.log).toEqual(["Trying 203.0.113.1:443..."]);
  });

  it("reads IPv6 and port-only targets from the log", () => {
    const target = (meta: Record<string, unknown>) => summarizeResultDetail({ result: { meta } }).connection;
    expect(target({ dest_ip: "", log_messages: ["Trying [2001:db8::1]:443..."] })).toMatchObject({ destIp: "2001:db8::1", destPort: 443 });
    expect(target({ dest_ip: "203.0.113.5", dest_port: 0, log_messages: ["Trying 203.0.113.5:8443..."] })).toMatchObject({ destIp: "203.0.113.5", destPort: 8443 });
    // A different address in the log (e.g. after a redirect) does not borrow its port.
    expect(target({ dest_ip: "203.0.113.5", dest_port: 0, log_messages: ["Trying 198.51.100.9:80..."] })).toMatchObject({ destIp: "203.0.113.5", destPort: null });
  });

  it("returns only public source addresses", () => {
    const src = (source_ip: string) => summarizeResultDetail({ result: { meta: { source_ip } } }).connection.sourceIp;
    expect(src("35.200.211.197")).toBe("35.200.211.197");
    expect(src("2600:1900::1")).toBe("2600:1900::1");
    for (const ip of ["10.1.2.3", "172.17.0.2", "192.168.1.1", "100.64.0.1", "::1", "fd00::1", "fe80::1", "::ffff:172.17.0.2", "not-an-ip"]) {
      expect(src(ip)).toBeNull();
    }
  });

  it("keeps both ends of a long log", () => {
    const d = summarizeResultDetail({ result: { meta: { log_messages: Array.from({ length: 50 }, (_, i) => `line ${i}`) } } });
    expect(d.log).toHaveLength(31);
    expect(d.log[0]).toBe("line 0");
    expect(d.log[10]).toBe("… 20 line(s) omitted …");
    expect(d.log.at(-1)).toBe("line 49");
  });
});
