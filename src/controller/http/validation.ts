import type { ZodType } from "zod";
import { BadRequestError } from "../../service/errors.js";

/**
 * Validate untrusted input against a schema, converting a Zod failure into a
 * `BadRequestError` (→ HTTP 400) with the structured issues. Returns the parsed,
 * fully-typed value on success.
 */
export function validate<T>(schema: ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new BadRequestError("invalid request", result.error.issues);
  }
  return result.data;
}

/** Extract a route `:id` param. */
export function paramId(params: unknown): string {
  const id = (params as { id?: unknown }).id;
  if (typeof id !== "string" || id.length === 0) {
    throw new BadRequestError("missing id parameter");
  }
  return id;
}
