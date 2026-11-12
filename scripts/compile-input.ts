/**
 * What every workflow build compiles: workflows/*.arazzo.yaml against the pinned QC snapshot and the read-only
 * allowlist. Shared by build-workflows.ts, check-spec.ts and the tests so they always compile the same thing.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CompileInput } from "./compile";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export function loadCompileInput(): CompileInput {
  const workflows = join(ROOT, "workflows");
  return {
    specText: readFileSync(join(ROOT, "sources", "apimetrics.qc.openapi.json"), "utf8"),
    readOnlyAllowlist: JSON.parse(readFileSync(join(ROOT, "sources", "read-only-operations.json"), "utf8")).operations,
    documents: readdirSync(workflows)
      .filter((f) => f.endsWith(".arazzo.yaml"))
      .sort()
      .map((f) => ({ file: `workflows/${f}`, text: readFileSync(join(workflows, f), "utf8") })),
  };
}
