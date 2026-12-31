import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { compile } from "../scripts/compile";

const ROOT = join(__dirname, "..");
const specText = readFileSync(join(ROOT, "sources", "apimetrics.qc.openapi.json"), "utf8");
const allowlist: string[] = JSON.parse(readFileSync(join(ROOT, "sources", "read-only-operations.json"), "utf8")).operations;

describe("hostname health investigation workflow", () => {
  it("compiles a workflow that gathers evidence across FAIL, WARNING, and SLOW categories", () => {
    const hostnameWorkflows = readFileSync(join(ROOT, "workflows", "hostname-recent-findings.arazzo.yaml"), "utf8");
    
    const { manifest } = compile({
      specText,
      readOnlyAllowlist: allowlist,
      documents: [{ file: "workflows/hostname-recent-findings.arazzo.yaml", text: hostnameWorkflows }],
    });

    const wf = manifest.workflows.find((w) => w.workflowId === "hostname_recent_findings");
    expect(wf).toBeDefined();
    
    // Should have three steps: listFailures, listWarnings, listSlow
    expect(wf!.steps).toHaveLength(3);
    expect(wf!.steps.map((s) => s.stepId)).toEqual(["listFailures", "listWarnings", "listSlow"]);
    
    // All steps should use list-results operation
    expect(wf!.steps.every((s) => s.operationId === "list-results")).toBe(true);
    
    // All steps should be GET (read-only)
    expect(wf!.steps.every((s) => s.method === "GET")).toBe(true);
    
    // Workflow should be read-only
    expect(wf!.annotations.readOnlyHint).toBe(true);
    expect(wf!.annotations.destructiveHint).toBe(false);
    
    // Workflow should be project-scoped
    expect(wf!.projectScoped).toBe(true);
    
    // Should require hostname, from, and to inputs
    expect(wf!.inputs.required).toEqual(["hostname", "from", "to"]);
    
    // Should have a hostnameFindings transform
    expect(wf!.transforms.findings).toBeDefined();
    expect(wf!.transforms.findings.name).toBe("hostnameFindings");
  });

  it("passes hostname and time window to the transform", () => {
    const hostnameWorkflows = readFileSync(join(ROOT, "workflows", "hostname-recent-findings.arazzo.yaml"), "utf8");
    
    const { manifest } = compile({
      specText,
      readOnlyAllowlist: allowlist,
      documents: [{ file: "workflows/hostname-recent-findings.arazzo.yaml", text: hostnameWorkflows }],
    });

    const wf = manifest.workflows.find((w) => w.workflowId === "hostname_recent_findings")!;
    const findingsTransform = wf.transforms.findings;
    
    // Transform should receive hostname input
    expect(findingsTransform.args.hostname).toBe("$inputs.hostname");
    
    // Transform should receive all three result arrays
    expect(findingsTransform.args.failures).toBe("$steps.listFailures.outputs.items");
    expect(findingsTransform.args.warnings).toBe("$steps.listWarnings.outputs.items");
    expect(findingsTransform.args.slow).toBe("$steps.listSlow.outputs.items");
    
    // Transform should receive the derived time window
    expect(findingsTransform.args.window).toBe("$derived.window");
  });

  it("uses derived time window for all list-results steps", () => {
    const hostnameWorkflows = readFileSync(join(ROOT, "workflows", "hostname-recent-findings.arazzo.yaml"), "utf8");
    
    const { manifest } = compile({
      specText,
      readOnlyAllowlist: allowlist,
      documents: [{ file: "workflows/hostname-recent-findings.arazzo.yaml", text: hostnameWorkflows }],
    });

    const wf = manifest.workflows.find((w) => w.workflowId === "hostname_recent_findings")!;
    
    // All steps should use derived window for from and time parameters
    for (const step of wf.steps) {
      const fromParam = step.parameters.find((p) => p.name === "from");
      const timeParam = step.parameters.find((p) => p.name === "time");
      
      expect(fromParam?.value).toBe("$derived.window.from");
      expect(timeParam?.value).toBe("$derived.window.to");
    }
    
    // Each step should filter by a different category
    const categories = wf.steps.map((step) => {
      const categoryParam = step.parameters.find((p) => p.name === "result_category");
      return categoryParam?.value;
    });
    expect(categories).toEqual(["FAIL", "WARNING", "SLOW"]);
  });

  it("uses pagination for all list-results steps", () => {
    const hostnameWorkflows = readFileSync(join(ROOT, "workflows", "hostname-recent-findings.arazzo.yaml"), "utf8");
    
    const { manifest } = compile({
      specText,
      readOnlyAllowlist: allowlist,
      documents: [{ file: "workflows/hostname-recent-findings.arazzo.yaml", text: hostnameWorkflows }],
    });

    const wf = manifest.workflows.find((w) => w.workflowId === "hostname_recent_findings")!;
    
    for (const step of wf.steps) {
      expect(step.pagination).toBeDefined();
      expect(step.pagination!.itemsPointer).toBe("/results");
      expect(step.pagination!.nextCursorPointer).toBe("/meta/next_cursor");
      expect(step.pagination!.morePointer).toBe("/meta/more");
      expect(step.pagination!.cursorParameter).toBe("cursor");
      expect(step.pagination!.maxPages).toBe(10);
      expect(step.pagination!.maxItems).toBe(1000);
    }
  });

  it("includes lineage information for the time window", () => {
    const hostnameWorkflows = readFileSync(join(ROOT, "workflows", "hostname-recent-findings.arazzo.yaml"), "utf8");
    
    const { manifest } = compile({
      specText,
      readOnlyAllowlist: allowlist,
      documents: [{ file: "workflows/hostname-recent-findings.arazzo.yaml", text: hostnameWorkflows }],
    });

    const wf = manifest.workflows.find((w) => w.workflowId === "hostname_recent_findings")!;
    
    expect(wf.lineage.windowFrom).toBe("$derived.window.from");
    expect(wf.lineage.windowTo).toBe("$derived.window.to");
  });

  it("provides a summary template referencing the window", () => {
    const hostnameWorkflows = readFileSync(join(ROOT, "workflows", "hostname-recent-findings.arazzo.yaml"), "utf8");
    
    const { manifest } = compile({
      specText,
      readOnlyAllowlist: allowlist,
      documents: [{ file: "workflows/hostname-recent-findings.arazzo.yaml", text: hostnameWorkflows }],
    });

    const wf = manifest.workflows.find((w) => w.workflowId === "hostname_recent_findings")!;
    
    expect(wf.summaryTemplate).toContain("$derived.window.from");
    expect(wf.summaryTemplate).toContain("$derived.window.to");
  });

  it("describes the workflow as read-only and limited to existing results", () => {
    const hostnameWorkflows = readFileSync(join(ROOT, "workflows", "hostname-recent-findings.arazzo.yaml"), "utf8");
    
    const { manifest } = compile({
      specText,
      readOnlyAllowlist: allowlist,
      documents: [{ file: "workflows/hostname-recent-findings.arazzo.yaml", text: hostnameWorkflows }],
    });

    const wf = manifest.workflows.find((w) => w.workflowId === "hostname_recent_findings")!;
    
    expect(wf.description).toMatch(/reads existing results only/i);
    expect(wf.description).toMatch(/does not run checks/i);
    expect(wf.description).toMatch(/Read-only/i);
  });

  it("requires the hostname input to be a string with minLength 1", () => {
    const hostnameWorkflows = readFileSync(join(ROOT, "workflows", "hostname-recent-findings.arazzo.yaml"), "utf8");
    
    const { manifest } = compile({
      specText,
      readOnlyAllowlist: allowlist,
      documents: [{ file: "workflows/hostname-recent-findings.arazzo.yaml", text: hostnameWorkflows }],
    });

    const wf = manifest.workflows.find((w) => w.workflowId === "hostname_recent_findings")!;
    
    const hostnameInput = wf.inputs.properties?.hostname;
    expect(hostnameInput?.type).toBe("string");
    expect(hostnameInput?.minLength).toBe(1);
  });

  it("requires from and to to be date-time strings", () => {
    const hostnameWorkflows = readFileSync(join(ROOT, "workflows", "hostname-recent-findings.arazzo.yaml"), "utf8");
    
    const { manifest } = compile({
      specText,
      readOnlyAllowlist: allowlist,
      documents: [{ file: "workflows/hostname-recent-findings.arazzo.yaml", text: hostnameWorkflows }],
    });

    const wf = manifest.workflows.find((w) => w.workflowId === "hostname_recent_findings")!;
    
    expect(wf.inputs.properties?.from?.type).toBe("string");
    expect(wf.inputs.properties?.from?.format).toBe("date-time");
    
    expect(wf.inputs.properties?.to?.type).toBe("string");
    expect(wf.inputs.properties?.to?.format).toBe("date-time");
  });

  it("uses the timeWindow derivation for the window", () => {
    const hostnameWorkflows = readFileSync(join(ROOT, "workflows", "hostname-recent-findings.arazzo.yaml"), "utf8");
    
    const { manifest } = compile({
      specText,
      readOnlyAllowlist: allowlist,
      documents: [{ file: "workflows/hostname-recent-findings.arazzo.yaml", text: hostnameWorkflows }],
    });

    const wf = manifest.workflows.find((w) => w.workflowId === "hostname_recent_findings")!;
    
    expect(wf.derived.window).toBeDefined();
    expect(wf.derived.window.name).toBe("timeWindow");
    expect(wf.derived.window.args.from).toBe("$inputs.from");
    expect(wf.derived.window.args.to).toBe("$inputs.to");
  });

  it("disallows additional input properties", () => {
    const hostnameWorkflows = readFileSync(join(ROOT, "workflows", "hostname-recent-findings.arazzo.yaml"), "utf8");
    
    const { manifest } = compile({
      specText,
      readOnlyAllowlist: allowlist,
      documents: [{ file: "workflows/hostname-recent-findings.arazzo.yaml", text: hostnameWorkflows }],
    });

    const wf = manifest.workflows.find((w) => w.workflowId === "hostname_recent_findings")!;
    
    expect(wf.inputs.additionalProperties).toBe(false);
  });
});