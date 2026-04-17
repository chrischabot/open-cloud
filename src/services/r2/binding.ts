import { Effect } from "effect";
import type { R2Bucket, R2MultipartUpload } from "../../types.ts";
import type { R2Handle, R2MultipartUploadHandle } from "./handle.ts";

export const createR2MultipartUploadBinding = (
  handle: R2MultipartUploadHandle,
): R2MultipartUpload => ({
  key: handle.key,
  uploadId: handle.uploadId,
  uploadPart: (partNumber, value) => Effect.runPromise(handle.uploadPart(partNumber, value)),
  abort: () => Effect.runPromise(handle.abort()),
  complete: (uploadedParts) => Effect.runPromise(handle.complete(uploadedParts)),
});

export const createR2BucketBinding = (handle: R2Handle): R2Bucket => ({
  head: (key) => Effect.runPromise(handle.head(key)),
  get: (key, options) => Effect.runPromise(handle.get(key, options)),
  put: (key, value, options) => Effect.runPromise(handle.put(key, value, options)),
  createMultipartUpload: async (key, options) =>
    createR2MultipartUploadBinding(
      await Effect.runPromise(handle.createMultipartUpload(key, options)),
    ),
  resumeMultipartUpload: (key, uploadId) =>
    createR2MultipartUploadBinding(
      Effect.runSync(handle.resumeMultipartUpload(key, uploadId)),
    ),
  delete: (keys) => Effect.runPromise(handle.delete(keys)),
  list: (options) => Effect.runPromise(handle.list(options)),
});

export const createR2Binding = createR2BucketBinding;