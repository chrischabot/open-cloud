import type {
  BindingConfig,
  QueueRetryOptions,
  R2HTTPMetadata,
  R2Range,
  R2StringChecksums,
} from "../types.ts";

export type HeaderEntries = Array<[string, string]>;

export interface WorkerCapabilities {
  fetch: boolean;
  scheduled: boolean;
  queue: boolean;
}

export interface SerializedError {
  name: string;
  message: string;
  stack?: string;
}

export interface SerializedHttpRequest {
  url: string;
  method: string;
  headers: HeaderEntries;
  body: Uint8Array | null;
}

export interface SerializedHttpResponse {
  status: number;
  statusText: string;
  headers: HeaderEntries;
  body: Uint8Array | null;
}

export interface SerializedDurableObjectId {
  id: string;
  name?: string;
}

export interface SerializedD1Statement {
  sql: string;
  params: unknown[];
}

export interface SerializedQueueMessage {
  id: string;
  timestamp: Date;
  body: unknown;
  attempts: number;
}

export interface SerializedQueueMessageDisposition {
  id: string;
  acked?: boolean;
  retry?: QueueRetryOptions;
}

export interface SerializedQueueDisposition {
  ackAll: boolean;
  retryAll?: QueueRetryOptions;
  messages: SerializedQueueMessageDisposition[];
}

export interface SerializedR2Checksums {
  md5?: ArrayBuffer;
  sha1?: ArrayBuffer;
  sha256?: ArrayBuffer;
  json: R2StringChecksums;
}

export interface SerializedR2Object {
  key: string;
  version: string;
  size: number;
  etag: string;
  httpEtag: string;
  checksums: SerializedR2Checksums;
  uploaded: Date;
  httpMetadata?: R2HTTPMetadata;
  customMetadata?: Record<string, string>;
  range?: R2Range;
  storageClass: string;
}

export interface SerializedR2ObjectBody extends SerializedR2Object {
  body: Uint8Array | null;
}

export interface SandboxWorkerData {
  workerId: string;
  workerName: string;
  scriptPath: string;
  bindings: Record<string, BindingConfig>;
}

export interface FetchRequestMessage extends SerializedHttpRequest {
  type: "fetch";
  requestId: string;
}

export interface FetchResponseMessage extends SerializedHttpResponse {
  type: "fetchResponse";
  requestId: string;
  cpuTimeMs: number;
}

export interface ScheduledRequestMessage {
  type: "scheduled";
  requestId: string;
  scheduledTime: number;
  cron: string;
}

export interface ScheduledResponseMessage {
  type: "scheduledResponse";
  requestId: string;
  cpuTimeMs: number;
}

export interface QueueRequestMessage {
  type: "queue";
  requestId: string;
  queue: string;
  messages: SerializedQueueMessage[];
}

export interface QueueResponseMessage {
  type: "queueResponse";
  requestId: string;
  cpuTimeMs: number;
  disposition?: SerializedQueueDisposition;
}

export interface BindingCallMessage {
  type: "bindingCall";
  callId: string;
  binding: string;
  method: string;
  args: unknown[];
}

export interface BindingResultMessage {
  type: "bindingResult";
  callId: string;
  result?: unknown;
  error?: SerializedError;
}

export interface WorkerReadyMessage {
  type: "ready";
  capabilities: WorkerCapabilities;
}

export interface WorkerErrorMessage {
  type: "error";
  requestId: string;
  message: string;
  error?: SerializedError;
  cpuTimeMs?: number;
}

export interface WaitUntilSettledMessage {
  type: "waitUntilSettled";
  requestId: string;
}

export type MainToWorkerMessage =
  | BindingResultMessage
  | FetchRequestMessage
  | ScheduledRequestMessage
  | QueueRequestMessage;

export type WorkerToMainMessage =
  | WorkerReadyMessage
  | BindingCallMessage
  | FetchResponseMessage
  | ScheduledResponseMessage
  | QueueResponseMessage
  | WorkerErrorMessage
  | WaitUntilSettledMessage;

export type RpcMessage = MainToWorkerMessage | WorkerToMainMessage;

const RPC_MARKER = "__platformRpcType";

type HeadersMarker = {
  __platformRpcType: "headers";
  entries: HeaderEntries;
};

type RequestMarker = {
  __platformRpcType: "request";
  request: SerializedHttpRequest;
};

type ResponseMarker = {
  __platformRpcType: "response";
  response: SerializedHttpResponse;
};

type StreamMarker = {
  __platformRpcType: "stream";
  body: Uint8Array;
};

type UrlMarker = {
  __platformRpcType: "url";
  value: string;
};

type BlobMarker = {
  __platformRpcType: "blob";
  body: Uint8Array;
  contentType: string;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object") {
    return false;
  }

  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isNullBodyStatus(status: number): boolean {
  return status === 101 || status === 204 || status === 205 || status === 304;
}

async function readBodyBytes(
  source: Request | Response | ReadableStream<Uint8Array> | Blob,
): Promise<Uint8Array | null> {
  if (source instanceof Request || source instanceof Response) {
    if (!source.body) {
      return null;
    }

    return new Uint8Array(await source.arrayBuffer());
  }

  if (typeof Blob !== "undefined" && source instanceof Blob) {
    return new Uint8Array(await source.arrayBuffer());
  }

  return new Uint8Array(await new Response(source).arrayBuffer());
}

export function serializeHeaders(headers: HeadersInit | Headers): HeaderEntries {
  const source = headers instanceof Headers ? headers : new Headers(headers);
  return Array.from(source.entries());
}

export function deserializeHeaders(entries: HeaderEntries): Headers {
  return new Headers(entries);
}

export function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

export function bytesToReadableStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  let delivered = false;

  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (delivered) {
        controller.close();
        return;
      }

      delivered = true;

      if (bytes.byteLength > 0) {
        controller.enqueue(bytes);
      }

      controller.close();
    },
  });
}

export async function serializeHttpRequest(request: Request): Promise<SerializedHttpRequest> {
  const clone = request.clone();

  return {
    url: clone.url,
    method: clone.method,
    headers: serializeHeaders(clone.headers),
    body: clone.body ? new Uint8Array(await clone.arrayBuffer()) : null,
  };
}

export function deserializeHttpRequest(data: SerializedHttpRequest): Request {
  const init: RequestInit = {
    method: data.method,
    headers: data.headers,
  };

  if (data.method !== "GET" && data.method !== "HEAD" && data.body !== null) {
    init.body = data.body;
  }

  return new Request(data.url, init);
}

export async function serializeHttpResponse(response: Response): Promise<SerializedHttpResponse> {
  const clone = response.clone();

  return {
    status: clone.status,
    statusText: clone.statusText,
    headers: serializeHeaders(clone.headers),
    body: clone.body ? new Uint8Array(await clone.arrayBuffer()) : null,
  };
}

export function deserializeHttpResponse(data: SerializedHttpResponse): Response {
  return new Response(
    isNullBodyStatus(data.status) ? undefined : (data.body ?? undefined),
    {
      status: data.status,
      statusText: data.statusText,
      headers: data.headers,
    },
  );
}

export async function serializeFetchRequest(
  requestId: string,
  request: Request,
): Promise<FetchRequestMessage> {
  const serialized = await serializeHttpRequest(request);

  return {
    type: "fetch",
    requestId,
    ...serialized,
  };
}

export function deserializeFetchRequest(message: FetchRequestMessage): Request {
  return deserializeHttpRequest(message);
}

export async function serializeFetchResponse(
  requestId: string,
  response: Response,
  cpuTimeMs: number,
): Promise<FetchResponseMessage> {
  const serialized = await serializeHttpResponse(response);

  return {
    type: "fetchResponse",
    requestId,
    cpuTimeMs,
    ...serialized,
  };
}

export function deserializeFetchResponse(message: FetchResponseMessage): Response {
  return deserializeHttpResponse(message);
}

export function serializeError(error: unknown): SerializedError {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      stack: error.stack,
    };
  }

  return {
    name: "Error",
    message: typeof error === "string" ? error : String(error),
  };
}

export function deserializeError(
  error?: SerializedError | string | null,
  fallbackMessage: string = "Worker RPC error",
): Error {
  const message = typeof error === "string"
    ? error
    : error?.message ?? fallbackMessage;

  const value = new Error(message);

  if (typeof error === "object" && error) {
    value.name = error.name || value.name;

    if (error.stack) {
      value.stack = error.stack;
    }
  }

  return value;
}

export async function serializeRpcValue(value: unknown): Promise<unknown> {
  if (value instanceof Headers) {
    const marker: HeadersMarker = {
      __platformRpcType: "headers",
      entries: serializeHeaders(value),
    };

    return marker;
  }

  if (value instanceof Request) {
    const marker: RequestMarker = {
      __platformRpcType: "request",
      request: await serializeHttpRequest(value),
    };

    return marker;
  }

  if (value instanceof Response) {
    const marker: ResponseMarker = {
      __platformRpcType: "response",
      response: await serializeHttpResponse(value),
    };

    return marker;
  }

  if (value instanceof URL) {
    const marker: UrlMarker = {
      __platformRpcType: "url",
      value: value.toString(),
    };

    return marker;
  }

  if (typeof Blob !== "undefined" && value instanceof Blob) {
    const marker: BlobMarker = {
      __platformRpcType: "blob",
      body: new Uint8Array(await value.arrayBuffer()),
      contentType: value.type,
    };

    return marker;
  }

  if (typeof ReadableStream !== "undefined" && value instanceof ReadableStream) {
    const body = await readBodyBytes(value);

    const marker: StreamMarker = {
      __platformRpcType: "stream",
      body: body ?? new Uint8Array(),
    };

    return marker;
  }

  if (Array.isArray(value)) {
    return Promise.all(value.map((entry) => serializeRpcValue(entry)));
  }

  if (isPlainObject(value)) {
    const entries = await Promise.all(
      Object.entries(value).map(async ([key, entry]) => {
        return [key, await serializeRpcValue(entry)] as const;
      }),
    );

    return Object.fromEntries(entries);
  }

  return value;
}

export function deserializeRpcValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => deserializeRpcValue(entry));
  }

  if (!value || typeof value !== "object") {
    return value;
  }

  const marker = (value as Record<string, unknown>)[RPC_MARKER];

  if (marker === "headers") {
    return deserializeHeaders((value as HeadersMarker).entries);
  }

  if (marker === "request") {
    return deserializeHttpRequest((value as RequestMarker).request);
  }

  if (marker === "response") {
    return deserializeHttpResponse((value as ResponseMarker).response);
  }

  if (marker === "stream") {
    return bytesToReadableStream((value as StreamMarker).body);
  }

  if (marker === "url") {
    return new URL((value as UrlMarker).value);
  }

  if (marker === "blob") {
    const blobMarker = value as BlobMarker;
    return new Blob([blobMarker.body], { type: blobMarker.contentType });
  }

  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, deserializeRpcValue(entry)]),
    );
  }

  return value;
}