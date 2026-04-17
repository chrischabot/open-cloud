import { Schema } from "effect";

const ErrorFields = {
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown),
} as const;

export class PlatformError extends Schema.TaggedErrorClass("PlatformError")(
  ErrorFields,
) {}

export class ConfigError extends Schema.TaggedErrorClass("ConfigError")(
  ErrorFields,
) {}

export class ConfigLoadError extends Schema.TaggedErrorClass("ConfigLoadError")(
  ErrorFields,
) {}

export class ConfigDecodeError extends Schema.TaggedErrorClass("ConfigDecodeError")(
  ErrorFields,
) {}

export type PlatformConfigError = ConfigLoadError | ConfigDecodeError;

export class StorageError extends Schema.TaggedErrorClass("StorageError")(
  ErrorFields,
) {}

export class PathsError extends Schema.TaggedErrorClass("PathsError")(
  ErrorFields,
) {}

export class DirectoryEnsureError extends Schema.TaggedErrorClass("DirectoryEnsureError")(
  ErrorFields,
) {}

export type PlatformPathsError = PathsError | DirectoryEnsureError;