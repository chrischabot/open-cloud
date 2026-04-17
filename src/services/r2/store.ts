import { Effect } from "effect";
import type {
  R2Bucket,
  R2GetOptions,
  R2ListOptions,
  R2MultipartOptions,
  R2MultipartUpload,
  R2Object,
  R2ObjectBody,
  R2Objects,
  R2PutOptions,
  R2UploadedPart,
} from "../../types.ts";
import { R2StorageError, R2ValidationError, type R2Error } from "./errors.ts";
import type { R2Handle, R2MultipartUploadHandle } from "./handle.ts";

type ClosableR2Bucket = R2Bucket & {
  close?: () => void;
};

interface CreateR2StoreOptions {
  readonly bucketName: string;
  readonly onClose?: () => void;
}

const validateKey = (bucketName: string, key: string, operation: string) =>
  Effect.try({
    try: () => {
      if (key.length === 0) {
        throw new Error("Object key must not be empty");
      }
      return key;
    },
    catch: (cause) =>
      new R2ValidationError({
        message: `Invalid R2 object key for bucket "${bucketName}"`,
        cause,
        bucketName,
        key,
        operation,
      }),
  });

const validateUploadId = (bucketName: string, uploadId: string, operation: string) =>
  Effect.try({
    try: () => {
      if (uploadId.trim().length === 0) {
        throw new Error("Upload ID must not be empty");
      }
      return uploadId;
    },
    catch: (cause) =>
      new R2ValidationError({
        message: `Invalid R2 multipart upload ID for bucket "${bucketName}"`,
        cause,
        bucketName,
        uploadId,
        operation,
      }),
  });

const validatePartNumber = (
  bucketName: string,
  uploadId: string,
  partNumber: number,
  operation: string,
) =>
  Effect.try({
    try: () => {
      if (!Number.isInteger(partNumber) || partNumber < 1) {
        throw new Error("Part number must be a positive integer");
      }
      return partNumber;
    },
    catch: (cause) =>
      new R2ValidationError({
        message: `Invalid R2 multipart part number for bucket "${bucketName}"`,
        cause,
        bucketName,
        uploadId,
        operation,
      }),
  });

const validateListOptions = (bucketName: string, options?: R2ListOptions) =>
  Effect.try({
    try: () => {
      if (options?.limit !== undefined && (!Number.isInteger(options.limit) || options.limit < 1)) {
        throw new Error("List limit must be a positive integer");
      }
      return options;
    },
    catch: (cause) =>
      new R2ValidationError({
        message: `Invalid R2 list options for bucket "${bucketName}"`,
        cause,
        bucketName,
        operation: "list",
      }),
  });

const validateUploadedParts = (
  bucketName: string,
  uploadId: string,
  uploadedParts: R2UploadedPart[],
) =>
  Effect.forEach(
    uploadedParts,
    (part) =>
      Effect.gen(function* () {
        yield* validatePartNumber(bucketName, uploadId, part.partNumber, "complete");

        if (part.etag.trim().length === 0) {
          return yield* Effect.fail(
            new R2ValidationError({
              message: `Invalid R2 multipart completion payload for bucket "${bucketName}"`,
              cause: new Error("Part ETag must not be empty"),
              bucketName,
              uploadId,
              operation: "complete",
            }),
          );
        }

        return part;
      }),
  );

const createMultipartUploadHandle = (
  bucketName: string,
  upload: R2MultipartUpload,
): R2MultipartUploadHandle => ({
  key: upload.key,
  uploadId: upload.uploadId,

  uploadPart: (partNumber, value) =>
    Effect.gen(function* () {
      yield* validatePartNumber(bucketName, upload.uploadId, partNumber, "uploadPart");

      return yield* Effect.tryPromise({
        try: () => upload.uploadPart(partNumber, value),
        catch: (cause) =>
          new R2StorageError({
            message: `Failed to upload R2 multipart part for bucket "${bucketName}"`,
            cause,
            bucketName,
            key: upload.key,
            uploadId: upload.uploadId,
            operation: "uploadPart",
          }),
      });
    }),

  abort: () =>
    Effect.tryPromise({
      try: () => upload.abort(),
      catch: (cause) =>
        new R2StorageError({
          message: `Failed to abort R2 multipart upload for bucket "${bucketName}"`,
          cause,
          bucketName,
          key: upload.key,
          uploadId: upload.uploadId,
          operation: "abortMultipartUpload",
        }),
    }),

  complete: (uploadedParts) =>
    Effect.gen(function* () {
      const safeUploadedParts = Array.from(
        yield* validateUploadedParts(bucketName, upload.uploadId, uploadedParts),
      );

      return yield* Effect.tryPromise({
        try: () => upload.complete(safeUploadedParts),
        catch: (cause) =>
          new R2StorageError({
            message: `Failed to complete R2 multipart upload for bucket "${bucketName}"`,
            cause,
            bucketName,
            key: upload.key,
            uploadId: upload.uploadId,
            operation: "completeMultipartUpload",
          }),
      });
    }),
});

export const createR2Store = (
  bucket: ClosableR2Bucket,
  options: CreateR2StoreOptions,
): R2Handle => {
  const { bucketName, onClose } = options;
  let closed = false;

  const head = (key: string): Effect.Effect<R2Object | null, R2Error> =>
    Effect.gen(function* () {
      const safeKey = yield* validateKey(bucketName, key, "head");

      return yield* Effect.tryPromise({
        try: () => bucket.head(safeKey),
        catch: (cause) =>
          new R2StorageError({
            message: `Failed to read R2 object metadata from bucket "${bucketName}"`,
            cause,
            bucketName,
            key: safeKey,
            operation: "head",
          }),
      });
    });

  const get = (
    key: string,
    getOptions?: R2GetOptions,
  ): Effect.Effect<R2ObjectBody | null, R2Error> =>
    Effect.gen(function* () {
      const safeKey = yield* validateKey(bucketName, key, "get");

      return yield* Effect.tryPromise({
        try: () => bucket.get(safeKey, getOptions),
        catch: (cause) =>
          new R2StorageError({
            message: `Failed to read R2 object from bucket "${bucketName}"`,
            cause,
            bucketName,
            key: safeKey,
            operation: "get",
          }),
      });
    });

  const put = (
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
    putOptions?: R2PutOptions,
  ): Effect.Effect<R2Object, R2Error> =>
    Effect.gen(function* () {
      const safeKey = yield* validateKey(bucketName, key, "put");

      return yield* Effect.tryPromise({
        try: () => bucket.put(safeKey, value, putOptions),
        catch: (cause) =>
          new R2StorageError({
            message: `Failed to write R2 object to bucket "${bucketName}"`,
            cause,
            bucketName,
            key: safeKey,
            operation: "put",
          }),
      });
    });

  const createMultipartUpload = (
    key: string,
    multipartOptions?: R2MultipartOptions,
  ): Effect.Effect<R2MultipartUploadHandle, R2Error> =>
    Effect.gen(function* () {
      const safeKey = yield* validateKey(bucketName, key, "createMultipartUpload");

      const upload = yield* Effect.tryPromise({
        try: () => bucket.createMultipartUpload(safeKey, multipartOptions),
        catch: (cause) =>
          new R2StorageError({
            message: `Failed to create R2 multipart upload for bucket "${bucketName}"`,
            cause,
            bucketName,
            key: safeKey,
            operation: "createMultipartUpload",
          }),
      });

      return createMultipartUploadHandle(bucketName, upload);
    });

  const resumeMultipartUpload = (
    key: string,
    uploadId: string,
  ): Effect.Effect<R2MultipartUploadHandle, R2Error> =>
    Effect.gen(function* () {
      const safeKey = yield* validateKey(bucketName, key, "resumeMultipartUpload");
      const safeUploadId = yield* validateUploadId(bucketName, uploadId, "resumeMultipartUpload");

      return yield* Effect.try({
        try: () =>
          createMultipartUploadHandle(
            bucketName,
            bucket.resumeMultipartUpload(safeKey, safeUploadId),
          ),
        catch: (cause) =>
          new R2StorageError({
            message: `Failed to resume R2 multipart upload for bucket "${bucketName}"`,
            cause,
            bucketName,
            key: safeKey,
            uploadId: safeUploadId,
            operation: "resumeMultipartUpload",
          }),
      });
    });

  const remove = (keys: string | string[]): Effect.Effect<void, R2Error> =>
    Effect.gen(function* () {
      if (Array.isArray(keys)) {
        const safeKeys = Array.from(
          yield* Effect.forEach(keys, (key) => validateKey(bucketName, key, "delete")),
        );

        return yield* Effect.tryPromise({
          try: () => bucket.delete(safeKeys),
          catch: (cause) =>
            new R2StorageError({
              message: `Failed to delete R2 objects from bucket "${bucketName}"`,
              cause,
              bucketName,
              operation: "delete",
            }),
        });
      }

      const safeKey = yield* validateKey(bucketName, keys, "delete");

      return yield* Effect.tryPromise({
        try: () => bucket.delete(safeKey),
        catch: (cause) =>
          new R2StorageError({
            message: `Failed to delete R2 object from bucket "${bucketName}"`,
            cause,
            bucketName,
            key: safeKey,
            operation: "delete",
          }),
      });
    });

  const list = (listOptions?: R2ListOptions): Effect.Effect<R2Objects, R2Error> =>
    Effect.gen(function* () {
      const safeOptions = yield* validateListOptions(bucketName, listOptions);

      return yield* Effect.tryPromise({
        try: () => bucket.list(safeOptions),
        catch: (cause) =>
          new R2StorageError({
            message: `Failed to list R2 objects in bucket "${bucketName}"`,
            cause,
            bucketName,
            operation: "list",
          }),
      });
    });

  const close = (): Effect.Effect<void, R2Error> =>
    Effect.gen(function* () {
      if (closed) {
        return;
      }

      // Mark as closed immediately to prevent double-close attempts,
      // even if subsequent cleanup steps throw.
      closed = true;

      yield* Effect.try({
        try: () => {
          bucket.close?.();
        },
        catch: (cause) =>
          new R2StorageError({
            message: `Failed to close R2 bucket "${bucketName}"`,
            cause,
            bucketName,
            operation: "close",
          }),
      });

      // Best-effort cache eviction — failures here do not affect
      // the closed state since the underlying resource is already released.
      try {
        onClose?.();
      } catch {
        // Swallow cleanup callback errors.
      }
    });

  return {
    bucketName,
    head,
    get,
    put,
    createMultipartUpload,
    resumeMultipartUpload,
    delete: remove,
    list,
    close,
  };
};

export const createR2Handle = createR2Store;