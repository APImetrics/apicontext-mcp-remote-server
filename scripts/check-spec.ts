/**
 * Check that an environment's live API has every operation the server calls, at the method and path the build took
 * from the pinned QC snapshot (see spec-compat.ts). The prod release runs this before deploying.
 *   npm run check:spec                          (prod: https://client.apimetrics.io/openapi.json)
 *   API_SPEC_URL=... npm run check:spec
 * Exits non-zero, naming each missing or moved operation and who uses it.
 */
import { compile, CompileError } from "./compile";
import { loadCompileInput } from "./compile-input";
import { findIncompatibilities, requiredRoutes } from "./spec-compat";
import { ROUTES as APPLY_ROUTES } from "../src/apply/executor";
import { LIST_PROJECTS } from "../src/mcp/coreTools";

const SPEC_URL = process.env.API_SPEC_URL ?? "https://client.apimetrics.io/openapi.json";

// The same compile build-workflows.ts does, so the routes are exactly the ones a release would call
let manifest;
try {
  ({ manifest } = compile(loadCompileInput()));
} catch (e) {
  if (e instanceof CompileError) {
    console.error(e.message);
    process.exit(1);
  }
  throw e;
}

const res = await fetch(SPEC_URL, { signal: AbortSignal.timeout(30_000) });
if (!res.ok) throw new Error(`Failed to fetch spec (${res.status}) from ${SPEC_URL}`);
const specText = await res.text();

const routes = requiredRoutes(manifest, APPLY_ROUTES, [LIST_PROJECTS]);
const errors = findIncompatibilities(routes, specText);
if (errors.length) {
  console.error(`${errors.length} operation(s) the server calls are missing from ${SPEC_URL}:\n  ✘ ${errors.join("\n  ✘ ")}`);
  process.exit(1);
}
const version = (() => {
  try {
    return JSON.parse(specText).info?.version;
  } catch {
    return undefined;
  }
})();
console.log(`✔ All ${new Set(routes.map((r) => `${r.method} ${r.path}`)).size} routes the server calls are in ${SPEC_URL}${version ? ` (${version})` : ""}.`);
