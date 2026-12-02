/**
 * `t3_question`: an agent leaves a question with the user and keeps working.
 * See docs/darkpi/plans/001-question-inbox.md, section 5.1.
 */
import {
  CommandId,
  type OrchestrationV2UserInputQuestion,
  OrchestratorMcpFailure,
  type RuntimeRequestId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { dispatchFailure, newCommandId, unavailable } from "../../threadAccess.ts";
import type { AskedQuestion, QuestionResult } from "./tools.ts";

/** A field the chosen action needs. */
const required = <A>(value: A | undefined, name: string, action: string) =>
  value === undefined
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `\`${action}\` needs \`${name}\`.`,
        }),
      )
    : Effect.succeed(value);

/**
 * Adds the fields the question card needs. Ids follow the position, so an amend
 * keeps the id of each question that stays in its place.
 */
const toUserInputQuestions = (
  questions: ReadonlyArray<AskedQuestion>,
): ReadonlyArray<OrchestrationV2UserInputQuestion> =>
  questions.map((question, index) => ({
    id: `question-${index + 1}`,
    header: question.header,
    question: question.question,
    options: question.options.map((option) => ({
      label: option.label,
      description: option.description,
      ...(option.preview === undefined ? {} : { preview: option.preview }),
    })),
    ...(question.multiSelect === undefined ? {} : { multiSelect: question.multiSelect }),
    allowCustomAnswer: true,
  }));

/** The same retry key on the same MCP session and thread gives the same command. */
const askCommandId = (
  requestNamespace: string,
  threadId: string,
  clientRequestId: string,
): CommandId =>
  CommandId.make(
    `command:mcp:${encodeURIComponent(requestNamespace)}:question:${encodeURIComponent(threadId)}:${encodeURIComponent(clientRequestId)}`,
  );

/** The same message as the access check of `actsAsCaller`, so the agent sees one message. */
const noActiveRun = () =>
  new OrchestratorMcpFailure({
    code: "parent_not_active",
    message: "The calling provider no longer owns an active thread run.",
  });

const callerThread = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  // A native subagent's scope names its parent thread, so its question goes there.
  const threadScope = yield* McpInvocationContext.requireThreadScope(scope, "t3_question");
  return { scope: threadScope, threadId: threadScope.thread.threadId };
});

const ask = Effect.fn("mcp.t3Question.ask")(function* (input: {
  readonly questions?: ReadonlyArray<AskedQuestion> | undefined;
  readonly clientRequestId?: string | undefined;
}) {
  const questions = yield* required(input.questions, "questions", "ask");
  const { scope, threadId } = yield* callerThread;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const commandId =
    input.clientRequestId === undefined
      ? yield* newCommandId()
      : askCommandId(scope.requestNamespace, threadId, input.clientRequestId);
  const requestId = ThreadManagementService.questionRequestId(commandId);
  const records = yield* threads
    .getThreadRecords(threadId, ["runs", "runtimeRequests"], { messageRoles: [] })
    .pipe(Effect.mapError(unavailable));
  // A retry finds its question and records nothing.
  const existing = records.runtimeRequests.find((request) => request.id === requestId);
  if (existing !== undefined) {
    return {
      requestId,
      status: existing.status === "pending" ? ("pending" as const) : ("closed" as const),
    };
  }
  const run = ThreadManagementService.latestActiveRun(records);
  // A run still in preparation has no root node yet; C1 cannot attach the question to it.
  if (
    run === undefined ||
    run.rootNodeId === null ||
    run.providerInstanceId !== scope.thread.providerInstanceId
  ) {
    return yield* noActiveRun();
  }
  yield* ThreadManagementService.recordQuestion({
    commandId,
    threadId,
    runId: run.id,
    questions: toUserInputQuestions(questions),
  }).pipe(Effect.mapError(dispatchFailure));
  return { requestId, status: "pending" as const };
});

const amend = Effect.fn("mcp.t3Question.amend")(function* (input: {
  readonly questions?: ReadonlyArray<AskedQuestion> | undefined;
  readonly requestId?: RuntimeRequestId | undefined;
  readonly note?: string | undefined;
}) {
  const requestId = yield* required(input.requestId, "requestId", "amend");
  const questions = yield* required(input.questions, "questions", "amend");
  const { threadId } = yield* callerThread;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  yield* ThreadManagementService.amendQuestion({
    commandId: yield* newCommandId(),
    threadId,
    requestId,
    questions: toUserInputQuestions(questions),
    note: input.note,
  }).pipe(Effect.mapError(dispatchFailure));
  const { turnItems } = yield* threads
    .getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["user_input_request"],
      messageRoles: [],
    })
    .pipe(Effect.mapError(unavailable));
  const item = turnItems.find(
    (candidate) => candidate.type === "user_input_request" && candidate.requestId === requestId,
  );
  return {
    requestId,
    revision: item?.type === "user_input_request" ? (item.revision ?? 1) : 1,
  };
});

const withdraw = Effect.fn("mcp.t3Question.withdraw")(function* (input: {
  readonly requestId?: RuntimeRequestId | undefined;
  readonly note?: string | undefined;
}) {
  const requestId = yield* required(input.requestId, "requestId", "withdraw");
  const { threadId } = yield* callerThread;
  yield* ThreadManagementService.withdrawQuestion({
    commandId: yield* newCommandId(),
    threadId,
    requestId,
    note: input.note,
  }).pipe(Effect.mapError(dispatchFailure));
  return { requestId, status: "withdrawn" as const };
});

const list = Effect.fn("mcp.t3Question.list")(function* () {
  const { threadId } = yield* callerThread;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const { runtimeRequests, turnItems } = yield* threads
    .getThreadRecords(threadId, ["runtimeRequests", "turnItems"], {
      turnItemTypes: ["user_input_request"],
      messageRoles: [],
    })
    .pipe(Effect.mapError(unavailable));
  return {
    questions: runtimeRequests
      .filter(
        (request) =>
          request.kind === "user_input" &&
          request.status === "pending" &&
          request.origin === "t3_question",
      )
      .toSorted(
        (left, right) => left.createdAt.epochMilliseconds - right.createdAt.epochMilliseconds,
      )
      .flatMap((request) => {
        const item = turnItems.find(
          (candidate) =>
            candidate.type === "user_input_request" && candidate.requestId === request.id,
        );
        return item?.type === "user_input_request"
          ? [
              {
                requestId: request.id,
                revision: item.revision ?? 1,
                headers: item.questions.map((question) => question.header),
                createdAt: request.createdAt,
              },
            ]
          : [];
      }),
  };
});

type QuestionInput = {
  readonly action: "ask" | "amend" | "withdraw" | "list";
  readonly questions?: ReadonlyArray<AskedQuestion> | undefined;
  readonly requestId?: RuntimeRequestId | undefined;
  readonly note?: string | undefined;
  readonly clientRequestId?: string | undefined;
};

/** Handles `t3_question` for the calling thread. */
export const handleQuestion = (
  input: QuestionInput,
): Effect.Effect<
  QuestionResult,
  OrchestratorMcpFailure,
  Effect.Services<ReturnType<typeof ask>> | Effect.Services<ReturnType<typeof list>>
> => {
  switch (input.action) {
    case "ask":
      return ask(input);
    case "amend":
      return amend(input);
    case "withdraw":
      return withdraw(input);
    case "list":
      return list();
  }
};
