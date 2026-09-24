/**
 * Refresh the committed OpenAPI snapshot the workflow build resolves against.
 *   npm run pull:spec           (defaults to QC)
 *   API_SPEC_URL=... npm run pull:spec
 */
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SPEC_URL = process.env.API_SPEC_URL ?? "https://qc-client.apimetrics.io/openapi.json";
const OUT = join(__dirname, "..", "sources", "apimetrics.qc.openapi.json");

const res = await fetch(SPEC_URL);
if (!res.ok) throw new Error(`Failed to fetch spec (${res.status}) from ${SPEC_URL}`);
const spec = await res.json();
await writeFile(OUT, JSON.stringify(spec, null, 2));
console.log(`Wrote ${OUT} from ${SPEC_URL}`);
