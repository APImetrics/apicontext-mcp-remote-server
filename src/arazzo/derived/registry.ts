/**
 * Allowlisted input derivations, referenced from YAML via
 * `x-apicontext-derived-inputs`. They run once per execution, after input
 * validation and before any step, and may use the execution clock. Results
 * are addressable as `$derived.<key>[.field]`. Like transforms, they are
 * reviewed TypeScript — YAML names them and passes arguments, nothing more.
 */

export class DerivationInputError extends Error {}

export interface DerivationContext {
  now: () => Date;
}

export interface Derivation {
  name: string;
  description: string;
  requiredArgs: string[];
  optionalArgs?: string[];
  /** Pure given (args, now). Throw DerivationInputError on bad input. */
  derive(args: Record<string, unknown>, ctx: DerivationContext): unknown;
}

const MAX_WINDOW_MINUTES = 31 * 24 * 60;

/**
 * timeWindow — resolve a UTC window from either an absolute `from`/`to` pair
 * or a relative `lastMinutes` (ending now, floored to the second).
 */
const timeWindow: Derivation = {
  name: "timeWindow",
  description: "UTC window from from/to or lastMinutes. With includeWarnings, also where a warnings list starts.",
  requiredArgs: [],
  optionalArgs: ["from", "to", "lastMinutes", "defaultLastMinutes", "includeWarnings"],
  derive({ from, to, lastMinutes, defaultLastMinutes, includeWarnings }, { now }) {
    const hasAbsolute = from !== undefined || to !== undefined;
    if (hasAbsolute && lastMinutes !== undefined) {
      throw new DerivationInputError("Give either lastMinutes or both from and to, not both.");
    }
    // A workflow may declare a default relative window for when none is given.
    if (!hasAbsolute && lastMinutes === undefined && typeof defaultLastMinutes === "number") lastMinutes = defaultLastMinutes;
    const hasRelative = lastMinutes !== undefined;
    if (!hasAbsolute && !hasRelative) {
      throw new DerivationInputError("A time window is required: give lastMinutes (e.g. 60) or both from and to (UTC ISO 8601).");
    }
    let start: Date;
    let end: Date;
    if (hasRelative) {
      if (typeof lastMinutes !== "number" || !Number.isInteger(lastMinutes) || lastMinutes < 1) {
        throw new DerivationInputError("lastMinutes must be a positive integer number of minutes.");
      }
      if (lastMinutes > MAX_WINDOW_MINUTES) {
        throw new DerivationInputError(`lastMinutes must be at most ${MAX_WINDOW_MINUTES} (31 days).`);
      }
      end = new Date(Math.floor(now().getTime() / 1000) * 1000);
      start = new Date(end.getTime() - lastMinutes * 60_000);
    } else {
      if (from === undefined || to === undefined) {
        throw new DerivationInputError("Both from and to are required when giving an absolute window.");
      }
      start = parseIso(from, "from");
      end = parseIso(to, "to");
      if (start >= end) throw new DerivationInputError("from must be earlier than to.");
      if (end.getTime() - start.getTime() > MAX_WINDOW_MINUTES * 60_000) {
        throw new DerivationInputError("The window may be at most 31 days.");
      }
    }
    return {
      from: start.toISOString(),
      to: end.toISOString(),
      minutes: Math.round((end.getTime() - start.getTime()) / 60_000),
      // The start is inclusive and the end exclusive, so starting at the end asks for nothing.
      ...(includeWarnings === undefined ? {} : { warningsFrom: (includeWarnings === false ? end : start).toISOString() }),
    };
  },
};

function parseIso(value: unknown, name: string): Date {
  if (typeof value !== "string") throw new DerivationInputError(`${name} must be a UTC ISO 8601 timestamp string.`);
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new DerivationInputError(`${name} is not a valid ISO 8601 timestamp (e.g. 2026-10-10T08:00:00Z).`);
  return d;
}

export const DERIVATIONS: ReadonlyMap<string, Derivation> = new Map([[timeWindow.name, timeWindow]]);
