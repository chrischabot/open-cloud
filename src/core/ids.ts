import { Schema } from "effect";

export const SAFE_RESOURCE_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * Branded ResourceId schema. Uses Schema.String with brand.
 * Validation is done via decodeResourceIdSync which checks the pattern.
 */
export const ResourceId = Schema.String.pipe(
  Schema.brand("ResourceId"),
);

export type ResourceId = typeof ResourceId.Type;

/**
 * Decode and validate a string as a ResourceId.
 * Checks the safe identifier pattern and ".." exclusion.
 * Throws on invalid input.
 */
export function decodeResourceIdSync(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("ResourceId must be a string");
  }

  if (!SAFE_RESOURCE_ID_PATTERN.test(value)) {
    throw new Error(
      `ResourceId "${value}" may only contain letters, numbers, ".", "_", and "-" (1-128 chars)`,
    );
  }

  if (value.includes("..")) {
    throw new Error(`ResourceId "${value}" must not contain ".."`);
  }

  return value;
}

export function isResourceId(value: unknown): value is ResourceId {
  if (typeof value !== "string") return false;
  return SAFE_RESOURCE_ID_PATTERN.test(value) && !value.includes("..");
}