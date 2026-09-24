/**
 * Compile workflows/*.arazzo.yaml against the pinned OpenAPI snapshot into
 *   src/generated/manifest.json    (runtime workflow manifest)
 *   src/generated/operations.json  (compact index for the discovery tools)
 * Exits non-zero with file › workflow › step › reason on any unsupported input.
 */
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compile, CompileError } from "./compile";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SPEC = join(ROOT, "sources", "apimetrics.qc.openapi.json");
const ALLOWLIST = join(ROOT, "sources", "read-only-operations.json");
const WORKFLOWS = join(ROOT, "workflows");
const OUT_DIR = join(ROOT, "src", "generated");

const files = (await readdir(WORKFLOWS)).filter((f) => f.endsWith(".arazzo.yaml")).sort();
const documents = await Promise.all(
  files.map(async (f) => ({ file: `workflows/${f}`, text: await readFile(join(WORKFLOWS, f), "utf8") })),
);
const allowlistDoc = JSON.parse(await readFile(ALLOWLIST, "utf8"));

try {
  const { manifest, operations } = compile({
    specText: await readFile(SPEC, "utf8"),
    readOnlyAllowlist: allowlistDoc.operations,
    documents,
  });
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
