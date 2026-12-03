/**
 * `t3_question`: an agent leaves a question with the user and keeps working.
 * See docs/darkpi/plans/001-question-inbox.md, section 5.1.
 */
import {
  CommandId,
  type OrchestrationV2UserInputQuestion,
  OrchestratorMcpFailure,
  type RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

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
    ...(question.explanation === undefined || question.explanation.trim().length === 0
      ? {}
      : { explanation: question.explanation }),
    ...(question.images === undefined || question.images.length === 0
      ? {}
      : { images: question.images }),
  }));

/** D-21: the most images one question can show. */
const MAX_QUESTION_IMAGES = 6;
const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "svg"]);

/**
 * Checks the image paths of each question before anything is recorded: the card shows the
 * files, so each path must be absolute and name an image file that exists.
 */
const checkImages = Effect.fn("mcp.t3Question.checkImages")(function* (
  questions: ReadonlyArray<AskedQuestion>,
  unchanged: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const invalid = (message: string) =>
    new OrchestratorMcpFailure({ code: "invalid_request", message: `${message} ${unchanged}` });
  for (const [index, question] of questions.entries()) {
    const images = question.images ?? [];
    const where = `Question ${index + 1} (${quoted(question.header)})`;
    if (images.length > MAX_QUESTION_IMAGES) {
      return yield* invalid(
        `${where} has ${images.length} images. Attach at most ${MAX_QUESTION_IMAGES}.`,
      );
    }
    for (const image of images) {
      if (!path.isAbsolute(image)) {
        return yield* invalid(
          `${where}: image ${quoted(image)} is not an absolute path. Pass the absolute path of the image file.`,
        );
      }
      if (!IMAGE_EXTENSIONS.has(path.extname(image).slice(1).toLowerCase())) {
        return yield* invalid(
          `${where}: ${quoted(image)} is not an image file. Use a png, jpg, jpeg, gif, webp, avif or svg file.`,
        );
      }
      const stat = yield* fileSystem.stat(image).pipe(Effect.option);
      if (Option.isNone(stat) || stat.value.type !== "File") {
        return yield* invalid(
          `${where}: image ${quoted(image)} does not exist or is not a regular file. Save the image first, then pass its path.`,
        );
      }
    }
  }
});

/**
 * The same retry key on the same MCP session and thread gives the same command base. A hash
 * keeps the length fixed, so every request id derived from it stays a short id (D-15).
 */
const askCommandBase = Effect.fn("mcp.t3Question.askCommandBase")(function* (
  requestNamespace: string,
  threadId: string,
  clientRequestId: string,
) {
  const crypto = yield* Digest.Digest;
  // oxlint-disable-next-line effecttsgo/global-json-in-effect -- A JSON triple keeps the parts apart.
  const key = JSON.stringify([requestNamespace, threadId, clientRequestId]);
  const bytes = new TextEncoder().encode(key);
  const digest = yield* crypto.digest(Digest.sha256, bytes).pipe(Effect.mapError(unavailable));
  return `command:mcp:question:${Hex.encode(digest)}`;
});

/** The command of the question at `index` of an ask. */
const askCommandId = (base: string, index: number): CommandId =>
  CommandId.make(`${base}:${index + 1}`);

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

/** Shows a header to the agent in a message. */
const quoted = (header: string) => JSON.stringify(header);

// D-15: each question becomes its own request, so the user can answer them in any order.
const ask = Effect.fn("mcp.t3Question.ask")(function* (input: {
  readonly questions?: ReadonlyArray<AskedQuestion> | undefined;
  readonly clientRequestId?: string | undefined;
}) {
  const questions = yield* required(input.questions, "questions", "ask");
  const { scope, threadId } = yield* callerThread;
  yield* checkImages(questions, "Nothing was recorded.");
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const clientRequestId = input.clientRequestId;
  const base =
    clientRequestId === undefined
      ? yield* newCommandId()
      : yield* askCommandBase(scope.requestNamespace, threadId, clientRequestId);
  const commandIds = questions.map((_, index) => askCommandId(base, index));
  const records = yield* threads
    .getThreadRecords(threadId, ["runs", "runtimeRequests", "turnItems"], {
      turnItemTypes: ["user_input_request"],
      messageRoles: [],
    })
    .pipe(Effect.mapError(unavailable));
  // A retry finds its questions by position and records only the ones that are missing.
  const requests: Array<QuestionAskEntry> = [];
  for (const [index, question] of questions.entries()) {
    const requestId = ThreadManagementService.questionRequestId(commandIds[index]!);
    const existing = records.runtimeRequests.find((request) => request.id === requestId);
    if (existing === undefined) {
      requests.push({ requestId, header: question.header, status: "missing" });
      continue;
    }
    const item = records.turnItems.find(
      (candidate) => candidate.type === "user_input_request" && candidate.requestId === requestId,
    );
    const stored = item?.type === "user_input_request" ? item : undefined;
    const storedQuestion = stored?.questions[0];
    // A retry with other questions at a position would skip a question without a word. An
    // amended request has other text on purpose, so only the first revision is compared.
    if (
      stored !== undefined &&
      (stored.revision ?? 1) === 1 &&
      (storedQuestion?.header !== question.header || storedQuestion?.question !== question.question)
    ) {
      return yield* retryMismatch(index, question.header, storedQuestion?.header ?? "");
    }
    requests.push({
      requestId,
      header: storedQuestion?.header ?? question.header,
      status: existing.status === "pending" ? "pending" : "closed",
    });
  }
  if (requests.every((request) => request.status !== "missing")) {
    return { requests: askedRequests(requests) };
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
  for (const [index, request] of requests.entries()) {
    if (request.status !== "missing") continue;
    yield* ThreadManagementService.recordQuestion({
      commandId: commandIds[index]!,
      threadId,
      runId: run.id,
      questions: toUserInputQuestions([questions[index]!]),
    }).pipe(
      Effect.mapError((error) => {
        const failure = dispatchFailure(error);
        return requests.some((entry) => entry.status !== "missing")
          ? partialAsk(requests, failure, clientRequestId)
          : failure;
      }),
    );
    requests[index] = { ...request, status: "pending" };
  }
  return { requests: askedRequests(requests) };
});

export type QuestionAskEntry = {
  readonly requestId: RuntimeRequestId;
  readonly header: string;
  readonly status: "pending" | "closed" | "missing";
};

/** The result entries, in question order. Every entry is recorded when this runs. */
const askedRequests = (requests: ReadonlyArray<QuestionAskEntry>) =>
  requests.flatMap(({ requestId, header, status }) =>
    status === "missing" ? [] : [{ requestId, header, status }],
  );

/** Names the questions an ask recorded before one failed, so the agent loses none of them. */
export const partialAsk = (
  requests: ReadonlyArray<QuestionAskEntry>,
  failure: OrchestratorMcpFailure,
  clientRequestId: string | undefined,
) => {
  const recorded = requests.filter((request) => request.status !== "missing");
  const missing = requests.filter((request) => request.status === "missing");
  return new OrchestratorMcpFailure({
    code: failure.code,
    message: [
      `Recorded ${recorded.length} of ${requests.length} questions: ${recorded
        .map((request) => `${quoted(request.header)} as ${request.requestId}`)
        .join(", ")}.`,
      `Not recorded: ${missing.map((request) => quoted(request.header)).join(", ")}. ${failure.message}`,
      clientRequestId === undefined
        ? "Ask again only the questions that were not recorded."
        : "To record the rest, call ask again with the same clientRequestId and the same full list of questions in the same order; the recorded ones are not asked twice.",
    ].join(" "),
  });
};

/** A retry key at a position that holds another question. */
const retryMismatch = (index: number, header: string, storedHeader: string) =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message: `Question ${index + 1} (${quoted(header)}) does not match question ${index + 1} already asked with this clientRequestId (${quoted(storedHeader)}). Nothing was recorded. A retry must send the same full list of questions in the same order with the same clientRequestId. To ask other questions, use a new clientRequestId.`,
  });

const amend = Effect.fn("mcp.t3Question.amend")(function* (input: {
  readonly questions?: ReadonlyArray<AskedQuestion> | undefined;
  readonly requestId?: RuntimeRequestId | undefined;
  readonly note?: string | undefined;
}) {
  const requestId = yield* required(input.requestId, "requestId", "amend");
  const questions = yield* required(input.questions, "questions", "amend");
  // D-15: a request holds one question, so an amend changes exactly one.
  if (questions.length !== 1) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        "`amend` takes exactly one question: pass `questions` with one item. Each requestId holds one question. To ask more questions, call `ask`.",
    });
  }
  const { threadId } = yield* callerThread;
  yield* checkImages(questions, "The question was not changed.");
  const stored = (yield* questionItem(threadId, requestId))?.questions[0];
  yield* ThreadManagementService.amendQuestion({
    commandId: yield* newCommandId(),
    threadId,
    requestId,
    questions: toUserInputQuestions([keepOmittedMedia(questions[0]!, stored)]),
    note: input.note,
  }).pipe(Effect.mapError(dispatchFailure));
  const item = yield* questionItem(threadId, requestId);
  return { requestId, revision: item?.revision ?? 1 };
});

/**
 * An amend that omits `explanation` or `images` keeps the stored value, so the agent can fix the
 * text without sending them again. An empty value clears it (`toUserInputQuestions`).
 */
const keepOmittedMedia = (
  asked: AskedQuestion,
  stored: OrchestrationV2UserInputQuestion | undefined,
): AskedQuestion => ({
  ...asked,
  ...(asked.explanation === undefined && stored?.explanation !== undefined
    ? { explanation: stored.explanation }
    : {}),
  ...(asked.images === undefined && stored?.images !== undefined ? { images: stored.images } : {}),
});

/** The question card of a request on the caller's thread, if it is there. */
const questionItem = Effect.fn("mcp.t3Question.questionItem")(function* (
  threadId: ThreadId,
  requestId: RuntimeRequestId,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const { turnItems } = yield* threads
    .getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["user_input_request"],
      messageRoles: [],
    })
    .pipe(Effect.mapError(unavailable));
  const item = turnItems.find(
    (candidate) => candidate.type === "user_input_request" && candidate.requestId === requestId,
  );
  return item?.type === "user_input_request" ? item : undefined;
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
