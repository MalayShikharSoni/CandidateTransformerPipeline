import { z } from "zod";
import { CanonicalCandidate, ProvenanceEntry } from "../schemas/canonical.js";
import type { FieldConfig, ProjectionConfig } from "../schemas/config.js";

/** A plain top-level field name: letters, digits and _, not starting with a digit. */
const TOP_LEVEL_FIELD = /^[a-zA-Z_]\w*$/;

/**
 * When a field is copied straight from a top-level canonical field
 * (e.g. from: "links"), reuse that field's schema from the canonical model,
 * so objects are checked key by key instead of just "is an object".
 */
function canonicalSchemaFor(from: string): z.ZodType | null {
  if (!TOP_LEVEL_FIELD.test(from)) {
    return null;
  }
  const shape = CanonicalCandidate.shape as Record<string, z.ZodType>;
  return shape[from] ?? null;
}

/** The Zod schema for a field's declared type, before missing values are allowed for. */
function baseSchemaForType(field: FieldConfig): z.ZodType {
  switch (field.type) {
    case "string":
      return z.string();
    case "number":
      return z.number();
    case "boolean":
      return z.boolean();
    case "string[]":
      return z.array(z.union([z.string(), z.null()]));
    case "number[]":
      return z.array(z.number());
    case "object":
      return canonicalSchemaFor(field.from) ?? z.record(z.string(), z.unknown());
    case "object[]":
      return (
        canonicalSchemaFor(field.from) ?? z.array(z.record(z.string(), z.unknown()))
      );
  }
}

/**
 * A field's schema, allowing a missing value: optional when on_missing is "omit", null otherwise.
 */
function fieldSchema(
  field: FieldConfig,
  onMissing: ProjectionConfig["on_missing"],
): z.ZodType {
  const base = baseSchemaForType(field);

  if (onMissing === "omit") {
    return base.optional();
  }

  return base.nullable();
}

/** Builds the Zod schema an output record must match, from the projection config. */
export function buildOutputSchema(config: ProjectionConfig): z.ZodObject {
  const shape: Record<string, z.ZodType> = {};

  for (const field of config.fields) {
    shape[field.path] = fieldSchema(field, config.on_missing);
  }

  if (config.include_confidence) {
    shape.overall_confidence = z.number().min(0).max(1);
    shape.provenance = z.array(ProvenanceEntry);
  }

  return z.strictObject(shape);
}

/** The first problem Zod found, as one readable line. */
function formatZodError(error: z.ZodError): string {
  const issue = error.issues[0];
  if (issue === undefined) {
    return "Validation failed: unknown schema error";
  }

  const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
  return `Validation failed: ${path} — ${issue.message}`;
}

/** The validate stage: checks a projected record against the config's schema. */
export function validateProjectedOutput(
  output: Record<string, unknown>,
  config: ProjectionConfig,
):
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; error: string } {
  const schema = buildOutputSchema(config);
  const result = schema.safeParse(output);

  if (!result.success) {
    return { ok: false, error: formatZodError(result.error) };
  }

  return { ok: true, data: result.data };
}
