import { Context, Effect } from "effect";
import type {
  MessageBatch,
  MessageSendRequest,
  QueueSendBatchOptions,
  QueueSendOptions,
} from "../../types.ts";
import type { QueuesError } from "./errors.ts";

export interface QueueProducerHandle<Body = unknown> {
  readonly queueName: string;
  send(message: Body, options?: QueueSendOptions): Effect.Effect<void, QueuesError>;
  sendBatch(
    messages: Iterable<MessageSendRequest<Body>>,
    options?: QueueSendBatchOptions,
  ): Effect.Effect<void, QueuesError>;
}

export type QueueConsumerHandler<Body = unknown> = (
  batch: MessageBatch<Body>,
) => Effect.Effect<void, QueuesError>;

export class QueuesService extends Context.Service<
  QueuesService,
  {
    readonly createProducer: <Body = unknown>(
      name: string,
    ) => Effect.Effect<QueueProducerHandle<Body>, QueuesError>;
    readonly registerConsumer: <Body = unknown>(
      name: string,
      handler: QueueConsumerHandler<Body>,
    ) => Effect.Effect<void, QueuesError>;
  }
>()("@platform/services/Queues") {}