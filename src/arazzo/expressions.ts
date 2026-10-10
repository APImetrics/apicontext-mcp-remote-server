/**
 * Arazzo runtime expressions — the supported subset, shared by the build-time
 * compiler (static validation) and the runtime executor (resolution).
 *
 * Supported:
 *   $inputs                                  (the whole validated input object)
 *   $inputs.<name>[.<field>…][#/json/pointer]
 *   $derived.<key>[.<field>…][#/json/pointer]   (x-apicontext-derived-inputs)
 *   $steps.<stepId>.outputs.<name>[.<field>…][#/json/pointer]
 *   $statusCode
 *   $response.body[#/json/pointer]
 *
 * A string that starts with "$" is a single expression; a string containing
 * "{$…}" is a template. Everything else is a literal. There is no eval.
 */
import { WorkflowError } from "./errors";

export type ExpressionRoot = "inputs" | "derived" | "steps" | "statusCode" | "responseBody";

export interface ParsedExpression {
  raw: string;
  root: ExpressionRoot;
  inputName?: string;
  derivedKey?: string;
  stepId?: string;
  outputName?: string;
  /** Extra dotted fields after the input/output name. */
  path: string[];
  pointer?: string;
}

export class ExpressionSyntaxError extends Error {}

const IDENT = /^[A-Za-z0-9_.-]+$/;

export function parseExpression(raw: string): ParsedExpression {
  const text = raw.trim();
  if (!text.startsWith("$")) throw new ExpressionSyntaxError(`"${raw}" is not a runtime expression`);
  const hashAt = text.indexOf("#");
  const head = hashAt === -1 ? text.slice(1) : text.slice(1, hashAt);
  const pointer = hashAt === -1 ? undefined : text.slice(hashAt + 1);
  if (pointer !== undefined && pointer !== "" && !pointer.startsWith("/")) {
    throw new ExpressionSyntaxError(`"${raw}": JSON pointer must start with "/"`);
  }
  if (!IDENT.test(head)) throw new ExpressionSyntaxError(`"${raw}": invalid characters`);
  const parts = head.split(".");

  switch (parts[0]) {
    case "inputs":
      return { raw, root: "inputs", inputName: parts[1], path: parts.slice(2), pointer };
    case "derived":
      if (!parts[1]) throw new ExpressionSyntaxError(`"${raw}": expected $derived.<key>`);
      return { raw, root: "derived", derivedKey: parts[1], path: parts.slice(2), pointer };
    case "steps":
      if (!parts[1] || parts[2] !== "outputs" || !parts[3]) {
        throw new ExpressionSyntaxError(`"${raw}": expected $steps.<stepId>.outputs.<name>`);
      }
      return { raw, root: "steps", stepId: parts[1], outputName: parts[3], path: parts.slice(4), pointer };
    case "statusCode":
      if (parts.length > 1 || pointer !== undefined) {
        throw new ExpressionSyntaxError(`"${raw}": $statusCode takes no path`);
      }
      return { raw, root: "statusCode", path: [] };
    case "response":
      if (parts[1] !== "body" || parts.length > 2) {
        throw new ExpressionSyntaxError(`"${raw}": only $response.body[#/pointer] is supported`);
      }
      return { raw, root: "responseBody", path: [], pointer };
    default:
      throw new ExpressionSyntaxError(`"${raw}": unsupported expression root "$${parts[0]}"`);
  }
}

/** Every expression string embedded in a value (single, template, nested). */
export function collectExpressions(value: unknown): string[] {
  const found: string[] = [];
  const visit = (v: unknown) => {
    if (typeof v === "string") {
      const t = v.trim();
      if (t.startsWith("$")) found.push(t);
      else for (const m of v.matchAll(/\{(\$[^}]+)\}/g)) found.push(m[1]);
    } else if (Array.isArray(v)) v.forEach(visit);
    else if (v && typeof v === "object") Object.values(v).forEach(visit);
  };
  visit(value);
  return found;
}

// ── Conditions ──────────────────────────────────────────────────────────────

export interface ParsedCondition {
  left: string;
  op?: "==" | "!=" | "<" | ">" | "<=" | ">=";
  right?: unknown;
}

/** `<expression> [<op> <literal>]`. No &&/||: list multiple criteria instead. */
export function parseCondition(condition: string): ParsedCondition {
  if (/&&|\|\|/.test(condition)) {
    throw new ExpressionSyntaxError(`"${condition}": && and || are not supported; use multiple criteria`);
  }
  const m = condition.match(/^\s*(\$[^\s=!<>]+)\s*(==|!=|<=|>=|<|>)\s*(.+?)\s*$/);
  if (!m) {
    const bare = condition.trim();
    parseExpression(bare);
    return { left: bare };
  }
  parseExpression(m[1]);
  return { left: m[1], op: m[2] as ParsedCondition["op"], right: parseLiteral(m[3]) };
}

function parseLiteral(token: string): unknown {
  if (token === "true") return true;
  if (token === "false") return false;
  if (token === "null") return null;
  if (/^-?\d+(\.\d+)?$/.test(token)) return Number(token);
  const q = token.match(/^'(.*)'$/) ?? token.match(/^"(.*)"$/);
  if (q) return q[1];
  throw new ExpressionSyntaxError(`"${token}" is not a literal (number, 'string', true, false, null)`);
}

// ── Runtime resolution ──────────────────────────────────────────────────────

export interface ExpressionScope {
  inputs: Record<string, unknown>;
  derived?: Record<string, unknown>;
  steps: Record<string, Record<string, unknown>>;
  response?: { statusCode: number; body: unknown };
}

/** Evaluate one expression; undefined when the referenced value is absent. */
export function evaluate(raw: string, scope: ExpressionScope): unknown {
  const e = parseExpression(raw);
  let value: unknown;
  switch (e.root) {
    case "inputs":
      value = e.inputName === undefined ? scope.inputs : walk(scope.inputs[e.inputName], e.path);
      break;
    case "derived":
      value = walk(scope.derived?.[e.derivedKey!], e.path);
      break;
    case "steps":
      value = walk(scope.steps[e.stepId!]?.[e.outputName!], e.path);
      break;
    case "statusCode":
      return scope.response?.statusCode;
    case "responseBody":
      value = scope.response?.body;
      break;
  }
  return e.pointer ? jsonPointer(value, e.pointer) : value;
}

const OPTIONAL_INPUT_REF = /^\$inputs\.([A-Za-z0-9_-]+)$/;

/**
 * If `value` is exactly `$inputs.<name>` for an optional input that was not
 * supplied, return true — the caller omits the field instead of failing.
 */
export function isAbsentOptionalInput(value: unknown, scope: ExpressionScope, optional?: ReadonlySet<string>): boolean {
  if (!optional?.size || typeof value !== "string") return false;
  const m = value.trim().match(OPTIONAL_INPUT_REF);
  return Boolean(m && optional.has(m[1]) && scope.inputs[m[1]] === undefined);
}

/**
 * Resolve a value, failing closed: any expression that resolves to undefined
 * raises UNRESOLVED_EXPRESSION naming the expression and where it was used.
 * Object fields bound to an absent optional input are omitted.
 */
export function resolveStrict(
  value: unknown,
  scope: ExpressionScope,
  where: { stepId?: string; field: string },
  optional?: ReadonlySet<string>,
): unknown {
  const fail = (expr: string): never => {
    throw new WorkflowError("UNRESOLVED_EXPRESSION", `${where.field}: "${expr}" did not resolve to a value`, {
      stepId: where.stepId,
    });
  };
  if (typeof value === "string") {
    const t = value.trim();
    if (t.startsWith("$")) {
      const v = evaluate(t, scope);
      return v === undefined ? fail(t) : v;
    }
    if (value.includes("{$")) {
      return value.replace(/\{(\$[^}]+)\}/g, (_m, expr: string) => {
        const v = evaluate(expr, scope);
        if (v === undefined) fail(expr);
        return v === null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
      });
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => resolveStrict(v, scope, where, optional));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (isAbsentOptionalInput(v, scope, optional)) continue;
      out[k] = resolveStrict(v, scope, where, optional);
    }
    return out;
  }
  return value;
}

/** Conditions are lenient: an absent value simply makes the condition false. */
export function evaluateCondition(condition: string, scope: ExpressionScope): boolean {
  const c = parseCondition(condition);
  const left = evaluate(c.left, scope);
  if (!c.op) return Boolean(left);
  if (left === undefined) return false;
  const right = c.right;
  switch (c.op) {
    case "==":
      return looseEquals(left, right);
    case "!=":
      return !looseEquals(left, right);
    case "<":
      return typeof left === "number" && typeof right === "number" && left < right;
    case ">":
      return typeof left === "number" && typeof right === "number" && left > right;
    case "<=":
      return typeof left === "number" && typeof right === "number" && left <= right;
    case ">=":
      return typeof left === "number" && typeof right === "number" && left >= right;
  }
}

/** Equality without JS coercion surprises: numbers compare to numeric strings only. */
function looseEquals(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === "number" && typeof b === "string") return String(a) === b;
  if (typeof a === "string" && typeof b === "number") return a === String(b);
  return false;
}

function walk(value: unknown, path: string[]): unknown {
  let cur = value;
  for (const key of path) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

function jsonPointer(value: unknown, pointer: string): unknown {
  if (pointer === "" || pointer === "/") return value;
  let cur = value;
  for (const raw of pointer.slice(1).split("/")) {
    const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (cur === null || typeof cur !== "object") return undefined;
    cur = Array.isArray(cur) ? cur[Number(key)] : (cur as Record<string, unknown>)[key];
  }
  return cur;
}
