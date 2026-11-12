/**
 * Compile workflows/*.arazzo.yaml against the pinned OpenAPI snapshot into
 *   src/generated/manifest.json    (runtime workflow manifest)
 *   src/generated/operations.json  (compact index for the discovery tools)
 * Exits non-zero with file › workflow › step › reason on any unsupported input.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { compile, CompileError } from "./compile";
import { loadCompileInput, ROOT } from "./compile-input";

const OUT_DIR = join(ROOT, "src", "generated");

try {
  const { manifest, operations } = compile(loadCompileInput());
  await mkdir(OUT_DIR, { recursive: true });
  await writeFile(join(OUT_DIR, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  await writeFile(join(OUT_DIR, "operations.json"), `${JSON.stringify(operations)}\n`);
  for (const wf of manifest.workflows) {
    const kind = wf.annotations.readOnlyHint ? "read-only" : "DESTRUCTIVE";
    console.log(`  ✔ ${wf.workflowId} (${wf.steps.length} step(s), ${kind}) ← ${wf.source}`);
  }
  console.log(`Compiled ${manifest.workflows.length} workflow(s); indexed ${operations.length} operations.`);
} catch (e) {
  if (e instanceof CompileError) {
    console.error(e.message);
    process.exit(1);
  }
  throw e;
}
