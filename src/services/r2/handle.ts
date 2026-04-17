import { Effect } from "effect";
import type {
  R2GetOptions,
  R2ListOptions,
  R2MultipartOptions,
  R2Object,
  R2ObjectBody,
  R2Objects,
  R2PutOptions,
  R2UploadedPart,
} from "../../types.ts";
import type { R2Error } from "./errors.ts";

export interface R2MultipartUploadHandle {
  readonly key: string;
  readonly uploadId: string;
  uploadPart(
    partNumber: number,
    value: ReadableStream | ArrayBuffer | string | Blob,
  ): Effect.Effect<R2UploadedPart, R2Error>;
  abort(): Effect.Effect<void, R2Error>;
  complete(uploadedParts: R2UploadedPart[]): Effect.Effect<R2Object, R2Error>;
}

export interface R2Handle {
  readonly bucketName: string;
  head(key: string): Effect.Effect<R2Object | null, R2Error>;
  get(key: string, options?: R2GetOptions): Effect.Effect<R2ObjectBody | null, R2Error>;
  put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
    options?: R2PutOptions,
  ): Effect.Effect<R2Object, R2Error>;
  createMultipartUpload(
    key: string,
    options?: R2MultipartOptions,
  ): Effect.Effect<R2MultipartUploadHandle, R2Error>;
  resumeMultipartUpload(
    key: string,
    uploadId: string,
  ): Effect.Effect<R2MultipartUploadHandle, R2Error>;
  delete(keys: string | string[]): Effect.Effect<void, R2Error>;
  list(options?: R2ListOptions): Effect.Effect<R2Objects, R2Error>;
  close(): Effect.Effect<void, R2Error>;
}