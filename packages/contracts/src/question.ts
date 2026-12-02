import * as Schema from "effect/Schema";

import { NonNegativeInt, ProjectId, RuntimeRequestId, ThreadId } from "./baseSchemas.ts";
import { OrchestrationV2UserInputQuestion } from "./orchestrationV2.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

/**
 * One open message-mode question on a thread that is not archived or deleted.
 * It holds no transcript text: the client reads the thread for context.
 */
export const QuestionListItem = Schema.Struct({
  requestId: RuntimeRequestId,
  threadId: ThreadId,
  threadTitle: Schema.String,
  projectId: ProjectId,
  /** Null if the project row is missing. */
  projectTitle: Schema.NullOr(Schema.String),
  providerInstanceId: ProviderInstanceId,
  model: Schema.String,
  createdAt: Schema.DateTimeUtc,
  /** The last change of the question card, for example an amend. */
  updatedAt: Schema.DateTimeUtc,
  /** Set on a question an agent asked with `t3_question`. Absent on a provider question. */
  origin: Schema.optional(Schema.Literal("t3_question")),
  /** Starts at 1. Send it as `expectedRevision` with the answer. */
  revision: NonNegativeInt,
  amendNote: Schema.optional(Schema.String),
  questions: Schema.Array(OrchestrationV2UserInputQuestion),
  responseMode: Schema.Literal("message"),
});
export type QuestionListItem = typeof QuestionListItem.Type;

/** The open questions of all threads, oldest first. */
export const QuestionList = Schema.Struct({
  questions: Schema.Array(QuestionListItem),
});
export type QuestionList = typeof QuestionList.Type;

export const QuestionsSubscribeInput = Schema.Struct({});
export type QuestionsSubscribeInput = typeof QuestionsSubscribeInput.Type;

export class QuestionsError extends Schema.TaggedError<QuestionsError>()("QuestionsError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}
