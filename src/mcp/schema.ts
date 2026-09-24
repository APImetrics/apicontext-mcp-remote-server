import { z } from "zod";
import type { JsonSchema } from "../arazzo/types";

/**
 * Convert the (build-validated) Arazzo inputs JSON Schema subset to Zod, so
 * the MCP tool advertises the same constraints the workflow enforces: nested
 * objects, typed arrays, enums, defaults, patterns, numeric bounds, minItems,
 * maxItems, uniqueItems and additionalProperties: false.
 *
 * This is presentation and first-line validation only. The executor still
 * validates arguments against the original JSON Schema before running.
 */
export function toZod(schema: JsonSchema): z.ZodType {
  let t: z.ZodType;
  switch (schema.type) {
    case "string": {
      if (schema.enum) {
        t = z.enum(schema.enum as [string, ...string[]]);
        break;
      }
      let s = z.string();
      if (schema.pattern !== undefined) s = s.regex(new RegExp(schema.pattern));
      if (schema.minLength !== undefined) s = s.min(schema.minLength);
      if (schema.maxLength !== undefined) s = s.max(schema.maxLength);
      t = s;
      break;
    }
    case "number":
    case "integer": {
      if (schema.enum) {
        t = z.literal(schema.enum as [number, ...number[]]);
        break;
      }
      let n = schema.type === "integer" ? z.number().int() : z.number();
      if (schema.minimum !== undefined) n = n.gte(schema.minimum);
      if (schema.maximum !== undefined) n = n.lte(schema.maximum);
      if (schema.exclusiveMinimum !== undefined) n = n.gt(schema.exclusiveMinimum);
      if (schema.exclusiveMaximum !== undefined) n = n.lt(schema.exclusiveMaximum);
      t = n;
      break;
    }
    case "boolean":
      t = z.boolean();
      break;
    case "array": {
      let a = z.array(schema.items ? toZod(schema.items) : z.unknown());
      if (schema.minItems !== undefined) a = a.min(schema.minItems);
      if (schema.maxItems !== undefined) a = a.max(schema.maxItems);
      t = schema.uniqueItems
        ? a
            .refine((v) => new Set(v.map((x) => JSON.stringify(x))).size === v.length, { message: "items must be unique" })
            .meta({ uniqueItems: true })
        : a;
      break;
    }
    case "object": {
      const required = new Set(schema.required ?? []);
      const shape: Record<string, z.ZodType> = {};
      for (const [name, prop] of Object.entries(schema.properties ?? {})) {
        const child = toZod(prop);
        shape[name] = required.has(name) || prop.default !== undefined ? child : child.optional();
      }
      t = schema.additionalProperties === false ? z.strictObject(shape) : z.object(shape);
      break;
    }
    default:
      t = z.unknown();
  }
  // Publish the author's exact pattern (RegExp.source would escape "/" as "\/").
  if (schema.pattern !== undefined && !schema.enum) t = t.meta({ pattern: schema.pattern });
  if (schema.format) t = t.meta({ format: schema.format });
  if (schema.description) t = t.describe(schema.description);
  if (schema.default !== undefined) t = t.default(schema.default as never);
  return t;
}
