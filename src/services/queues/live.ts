import { Effect, Layer } from "effect";
import { decodeResourceIdSync } from "../../core/ids.ts";
import { PlatformPaths } from "../../core/paths/PlatformPaths.ts";
import type {
  MessageBatch,
  MessageSendRequest,
  QueueSendBatchOptions,
  QueueSendOptions,
} from "../../types.ts";
import { createQueueBroker } from "../queues.ts";
import { QueueDeliveryError, QueueError, type QueuesError } from "./errors.ts";
import {
  type QueueConsumerHandler,
  type QueueProducerHandle,
  QueuesService,
} from "./QueuesService.ts";

type ProducerLike<Body> = {
  send(message: Body, options?: QueueSendOptions): Promise<void>;
  sendBatch(
    messages: Iterable<MessageSendRequest<Body>>,
    options?: QueueSendBatchOptions,
  ): Promise<void>;
};

const validateQueueName = (queueName: string) =>
  Effect.try({
    try: () => decodeResourceIdSync(queueName),
    catch: (cause) =>
      new QueueError({
        message: `Invalid queue name "${queueName}"`,
        cause,
        queueName,
        operation: "validateQueueName",
      }),
  });

const createProducerHandle = <Body>(
  queueName: string,
  producer: ProducerLike<Body>,
): QueueProducerHandle<Body> => ({
  queueName,

  send: (message, options) =>
    Effect.tryPromise({
      try: () => producer.send(message, options),
      catch: (cause) =>
        new QueueError({
          message: `Failed to send message to queue "${queueName}"`,
          cause,
          queueName,
          operation: "send",
        }),
    }),

  sendBatch: (messages, options) =>
    Effect.tryPromise({
      try: () => producer.sendBatch(messages, options),
      catch: (cause) =>
        new QueueError({
          message: `Failed to send batch to queue "${queueName}"`,
          cause,
          queueName,
          operation: "sendBatch",
        }),
    }),
});

export const QueuesServiceLive = Layer.effect(
  QueuesService,
  Effect.gen(function* () {
    const paths = yield* PlatformPaths;

    yield* paths.ensureDirs;

    const broker = yield* Effect.acquireRelease(
      Effect.gen(function* () {
        const broker = yield* Effect.try({
          try: () => createQueueBroker(paths.dataDir),
          catch: (cause) =>
            new QueueError({
              message: "Failed to initialize queue broker",
              cause,
              operation: "initialize",
            }),
        });

        yield* Effect.try({
          try: () => {
            broker.startPolling();
          },
          catch: (cause) => {
            try {
              broker.shutdown();
            } catch {
              // Best-effort cleanup for failed startup.
            }

            return new QueueError({
              message: "Failed to start queue polling",
              cause,
              operation: "startPolling",
            });
          },
        });

        return broker;
      }),
      (broker) =>
        Effect.tryPromise({
          try: () => broker.close(),
          catch: (cause) =>
            new QueueError({
              message: "Failed to close queue broker",
              cause,
              operation: "close",
            }),
        }).pipe(Effect.catchAll(() => Effect.succeed(undefined))),
    );

    const createProducer = <Body = unknown>(
      name: string,
    ): Effect.Effect<QueueProducerHandle<Body>, QueuesError> =>
      Effect.gen(function* () {
        const safeQueueName = yield* validateQueueName(name);
        const producer = yield* Effect.try({
          try: () => broker.createProducer<Body>(safeQueueName),
          catch: (cause) =>
            new QueueError({
              message: `Failed to create queue producer for "${safeQueueName}"`,
              cause,
              queueName: safeQueueName,
              operation: "createProducer",
            }),
        });

        return createProducerHandle(safeQueueName, producer);
      });

    const registerConsumer = <Body = unknown>(
      name: string,
      handler: QueueConsumerHandler<Body>,
    ): Effect.Effect<void, QueuesError> =>
      Effect.gen(function* () {
        const safeQueueName = yield* validateQueueName(name);

        return yield* Effect.try({
          try: () => {
            broker.registerConsumer(safeQueueName, async (batch) => {
              try {
                await Effect.runPromise(handler(batch as MessageBatch<Body>));
              } catch (cause) {
                if (cause instanceof QueueError || cause instanceof QueueDeliveryError) {
                  throw cause;
                }

                throw new QueueDeliveryError({
                  message: `Queue consumer failed for "${safeQueueName}"`,
                  cause,
                  queueName: safeQueueName,
                  operation: "deliver",
                });
              }
            });
          },
          catch: (cause) =>
            new QueueError({
              message: `Failed to register queue consumer for "${safeQueueName}"`,
              cause,
              queueName: safeQueueName,
              operation: "registerConsumer",
            }),
        });
      });

    return { createProducer, registerConsumer };
  }),
);