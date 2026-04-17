/**
 * Compatibility shim preserving synchronous validation APIs.
 * Delegates to core/ids.ts for ResourceId validation.
 */
import { SAFE_RESOURCE_ID_PATTERN, decodeResourceIdSync } from "./core/ids.ts";

const SAFE_IDENTIFIER_PATTERN = SAFE_RESOURCE_ID_PATTERN;

export function assertSafeIdentifier(
  value: string,
  label: string = "identifier",
): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }

  if (
    value.includes("\0") ||
    value.includes("/") ||
    value.includes("\\") ||
    value.includes("..")
  ) {
    throw new Error(`${label} contains invalid path characters`);
  }

  if (!SAFE_IDENTIFIER_PATTERN.test(value)) {
    throw new Error(
      `${label} may only contain letters, numbers, ".", "_", and "-"`,
    );
  }

  return value;
}

export function assertSafeResourceId(
  resourceId: string,
  label: string = "resource ID",
): string {
  // First validate as a safe identifier (path safety checks)
  assertSafeIdentifier(resourceId, label);

  // Then validate through the branded ResourceId schema.
  // Let decodeResourceIdSync's actual error propagate for accurate diagnostics.
  decodeResourceIdSync(resourceId);

  return resourceId;
}

export function assertSafeDurableObjectId(id: string): string {
  return assertSafeIdentifier(id, "Durable Object ID");
}

export function normalizeRoutePrefix(
  prefix: string,
  label: string = "route prefix",
): string {
  if (!prefix.startsWith("/")) {
    throw new Error(`${label} must start with "/"`);
  }

  if (prefix.length > 1 && prefix.endsWith("/")) {
    return prefix.slice(0, -1);
  }

  return prefix;
}