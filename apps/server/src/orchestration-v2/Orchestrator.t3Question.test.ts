import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2UserInputQuestion,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as DelegatedTaskQuestionReactor from "./DelegatedTaskQuestionReactor.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };

/** What a test adapter saw: each turn's input, and a way to end the last turn. */
type TurnRecorder = {
  readonly inputs: Array<ProviderAdapter.ProviderAdapterTurnInput>;
  readonly completeLast: Array<Effect.Effect<void>>;
  /** Ends the turn at the same index as a provider that dropped its prompt. */
  readonly dropLast: Array<Effect.Effect<void>>;
  /** The steers the provider took. */
  readonly steers: Array<string>;
  /** Set to make the provider decline each steer. */
  declineSteers?: boolean;
  /** How many of the next turn starts fail, as a transport or API error would. */
  failStarts?: number;
  /** How the provider applies a new model selection; `apply_on_next_turn` when unset. */
  selectionTransition?: Effect.Success<
    ReturnType<ProviderAdapter.ProviderAdapter["Service"]["planSelectionTransition"]>
  >;
  /** Set to make the provider hold each steer it takes, unread, as Claude does. */
  holdSteers?: boolean;
  /** Set to make an interrupt end the running turn, as a provider that stops it does. */
  interruptEndsTurn?: boolean;
  /** Set to give the session a native resume, which Codex sends as a turn with empty input. */
  nativeResume?: boolean;
  /** How the session answers whether it kept a cut turn's request; unset gives no answer. */
  cutTurnKept?: boolean;
  /** Set to make a fork carry its history as a handoff, as a provider without native fork does. */
  noNativeFork?: boolean;
  /** Set to make the session lose its native threads, as after a restart that lost them. */
  failResumeThread?: boolean;
  /** Runs after the provider took a turn and before its start returns. */
  onStarted?: (turn: ProviderAdapter.ProviderAdapterTurnInput) => Effect.Effect<void>;
};
const turnRecorder = (): TurnRecorder => ({
  inputs: [],
  completeLast: [],
  dropLast: [],
  steers: [],
});

/** A provider whose sessions start turns that keep running until the test ends them. */
const makeAdapter = (
  supportsActiveSteering: boolean,
  cwd: string,
  recorder?: TurnRecorder,
  instance: ProviderInstanceId = instanceId,
) => {
  const capabilities = {
    ...CodexProviderCapabilities,
    threads: {
      ...CodexProviderCapabilities.threads,
      ...(recorder?.noNativeFork === true ? { canForkThread: false, canForkFromTurn: false } : {}),
    },
    turns: { ...CodexProviderCapabilities.turns, supportsActiveSteering },
  };
  const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
    instanceId: instance,
    driver,
    getCapabilities: () => Effect.succeed(capabilities),
    planSelectionTransition: () =>
      Effect.succeed(recorder?.selectionTransition ?? { type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        const now = yield* DateTime.now;
        /** What the provider sends when it stops each running turn. */
        const interrupts = new Map<string, Effect.Effect<void>>();
        const startTurn = (turn: ProviderAdapter.ProviderAdapterTurnInput) => {
          if (recorder !== undefined && (recorder.failStarts ?? 0) > 0) {
            recorder.failStarts = recorder.failStarts! - 1;
            return Effect.fail(
              new ProviderAdapter.ProviderAdapterTurnStartError({
                driver,
                threadId: turn.threadId,
                providerThreadId: turn.providerThread.id,
                runId: turn.runId,
                cause: new Error("Connection reset"),
              }),
            );
          }
          const providerTurn = {
            id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
            providerThreadId: turn.providerThread.id,
            nodeId: turn.rootNodeId,
            runAttemptId: turn.attemptId,
            nativeTurnRef: {
              driver,
              nativeId: `native:${turn.attemptId}`,
              strength: "strong" as const,
            },
            ordinal: turn.providerTurnOrdinal,
            status: "running" as const,
            startedAt: now,
            completedAt: null,
          };
          const ending = (
            status: "completed" | "interrupted",
            promptDropped?: true,
          ): Effect.Effect<void> =>
            Queue.offerAll(events, [
              {
                type: "provider_turn.updated",
                driver,
                providerTurn: { ...providerTurn, status, completedAt: now },
              },
              {
                type: "turn.terminal",
                driver,
                providerThreadId: turn.providerThread.id,
                providerTurnId: providerTurn.id,
                runOrdinal: turn.runOrdinal,
                status,
                failure: null,
                threadDisposition: "reusable",
                ...(promptDropped === undefined ? {} : { promptDropped }),
              },
            ]).pipe(Effect.asVoid);
          recorder?.inputs.push(turn);
          recorder?.dropLast.push(ending("completed", true));
          recorder?.completeLast.push(ending("completed"));
          interrupts.set(providerTurn.id, ending("interrupted"));
          return Queue.offer(events, {
            type: "provider_turn.updated",
            driver,
            providerTurn,
          }).pipe(Effect.andThen(recorder?.onStarted?.(turn) ?? Effect.void), Effect.asVoid);
        };
        return {
          instanceId: instance,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: instance,
            status: "ready",
            cwd,
            model: modelSelection.model,
            capabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId, existingProviderThread }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${threadId}`),
              driver,
              providerInstanceId: instance,
              providerSessionId: input.providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: {
                driver,
                // A session that lost the native thread opens a fresh one.
                nativeId:
                  recorder?.failResumeThread === true &&
                  existingProviderThread?.nativeThreadRef === null
                    ? "native-thread-fresh"
                    : "native-thread",
                strength: "strong",
              },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) =>
            recorder?.failResumeThread === true
              ? Effect.fail(
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver,
                    detail: "The native thread is gone",
                  }),
                )
              : Effect.succeed(providerThread),
          startTurn,
          // Codex resumes a turn as a start with empty input.
          ...(recorder?.nativeResume === true
            ? {
                resumeTurn: (resume: ProviderAdapter.ProviderAdapterResumeTurnInput) =>
                  startTurn(ProviderAdapter.resumeTurnInput(resume)),
              }
            : {}),
          ...(recorder?.cutTurnKept === undefined
            ? {}
            : { nativeTurnKept: () => Effect.succeed(recorder.cutTurnKept === true) }),
          steerTurn: (steer) =>
            recorder?.declineSteers === true
              ? Effect.fail(
                  new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                    driver,
                    providerThreadId: steer.providerThread.id,
                    providerTurnId: steer.providerTurnId,
                  }),
                )
              : Effect.sync(() => {
                  recorder?.steers.push(steer.message.text);
                }).pipe(
                  // A held steer stays pending until the agent reads it.
                  Effect.andThen(
                    recorder?.holdSteers === true
                      ? Queue.offer(events, {
                          type: "steer.updated",
                          driver,
                          threadId: steer.threadId,
                          runId: steer.runId,
                          messageId: steer.message.messageId,
                          status: "pending",
                        })
                      : Effect.void,
                  ),
                  Effect.asVoid,
                ),
          interruptTurn: ({ providerTurnId }) =>
            recorder?.interruptEndsTurn === true
              ? (interrupts.get(providerTurnId) ?? Effect.void)
              : Effect.void,
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  };
  return adapter;
};

/** The worker does not run, so each run stays in preparation, which counts as active. */
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "t3-question" },
    ProviderAdapterRegistry.layerFromAdapters([
      {
        instanceId,
        driver,
        getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
        openSession: () => Effect.die("No provider process needed for question commands"),
      } as ProviderAdapter.ProviderAdapter["Service"],
    ]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const colorQuestion: OrchestrationV2UserInputQuestion = {
  id: "color",
  header: "Color",
  question: "Which color?",
  options: [
    { label: "Red", description: "Warm" },
    { label: "Blue", description: "Cool" },
  ],
};
const sizeQuestion: OrchestrationV2UserInputQuestion = {
  id: "size",
  header: "Size",
  question: "Which size?",
  options: [{ label: "Small", description: "Fits in a pocket" }],
};

const createThread = (threadId: ThreadId, worktreePath: string | null = null) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:t3-question"),
      title: "Question thread",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath,
      createdBy: "user",
      creationSource: "web",
    });
  });

const startRun = (threadId: ThreadId, worktreePath: string | null = null) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* createThread(threadId, worktreePath);
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`start:${threadId}`),
      threadId,
      messageId: MessageId.make(`message:start:${threadId}`),
      text: "Do the work",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    return (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
  });

const record = (threadId: ThreadId, runId: RunId, requestId: string, commandId = requestId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    return yield* orchestrator.dispatch({
      type: "user_input.record",
      commandId: CommandId.make(`record:${commandId}`),
      threadId,
      runId,
      requestId: RuntimeRequestId.make(requestId),
      questions: [colorQuestion],
    });
  });

const endRun = (threadId: ThreadId, run: OrchestrationV2Run, status: "completed" | "interrupted") =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    yield* (yield* EventSink.EventSinkV2).write({
      events: [
        {
          id: EventId.make(`event:end:${run.id}`),
          type: "run.updated",
          threadId,
          runId: run.id,
          occurredAt: now,
          payload: { ...run, status, completedAt: now },
        },
      ],
    });
  });

/** A message-mode question as Codex records it: no origin, so it keeps upstream behavior. */
const seedCodexQuestion = (
  threadId: ThreadId,
  run: OrchestrationV2Run | null,
  id: string,
  request: { readonly origin?: "t3_question" } = {},
) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const nodeId = NodeId.make(`node:${id}`);
    const requestId = RuntimeRequestId.make(id);
    yield* (yield* EventSink.EventSinkV2).write({
      events: [
        // Codex puts a question on its own node of the run that asked it.
        ...(run === null
          ? []
          : [
              {
                id: EventId.make(`event:node:${id}`),
                type: "node.updated" as const,
                threadId,
                runId: run.id,
                nodeId,
                occurredAt: now,
                payload: {
                  id: nodeId,
                  threadId,
                  runId: run.id,
                  parentNodeId: run.rootNodeId,
                  rootNodeId: run.rootNodeId!,
                  kind: "user_input_request" as const,
                  status: "waiting" as const,
                  countsForRun: false,
                  providerThreadId: run.providerThreadId,
                  providerTurnId: null,
                  nativeItemRef: null,
                  runtimeRequestId: requestId,
                  checkpointScopeId: null,
                  startedAt: now,
                  completedAt: null,
                },
              },
            ]),
        {
          id: EventId.make(`event:request:${id}`),
          type: "runtime-request.updated",
          threadId,
          ...(run === null ? {} : { runId: run.id }),
          nodeId,
          occurredAt: now,
          payload: {
            id: requestId,
            nodeId,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "message" },
            ...request,
            createdAt: now,
            resolvedAt: null,
          },
        },
        {
          id: EventId.make(`event:item:${id}`),
          type: "turn-item.updated",
          threadId,
          nodeId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`turn-item:${id}`),
            type: "user_input_request",
            threadId,
            runId: run?.id ?? null,
            nodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 100,
            status: "waiting",
            title: null,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            requestId,
            questions: [colorQuestion],
            responseMode: "message",
          },
        },
      ],
    });
    return requestId;
  });

/** D-23: the message a `t3_question` agent gets for a picked option of `colorQuestion`. */
const colorAnswer = (requestId: string, label: string) =>
  `<question_answer request_id="${requestId}" header="Color">
<question>
Which color?
</question>
<answer kind="option">${label}</answer>
</question_answer>`;

const failureMessage = (exit: Exit.Exit<unknown, unknown>) => {
  assert.isTrue(Exit.isFailure(exit));
  return Exit.isFailure(exit) ? String(exit.cause) : "";
};

it.effect("records a t3_question question on its own node under the active run", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:t3-question-record");
    const run = yield* startRun(threadId);
    const before = yield* orchestrator.getThreadProjection(threadId);
    const rootNodeBefore = before.nodes.find((node) => node.id === run.rootNodeId);
    const now = yield* DateTime.now;

    yield* record(threadId, run.id, "request:record");

    const recorded = yield* orchestrator.getThreadProjection(threadId);
    assert.deepEqual(
      recorded.runtimeRequests.find((request) => request.id === "request:record"),
      {
        id: RuntimeRequestId.make("request:record"),
        nodeId: NodeId.make("node:t3-question:request:record"),
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: now,
        resolvedAt: null,
        origin: "t3_question",
      },
    );
    const node = recorded.nodes.find(
      (candidate) => candidate.id === "node:t3-question:request:record",
    );
    assert.deepEqual(node, {
      id: NodeId.make("node:t3-question:request:record"),
      threadId,
      runId: run.id,
      parentNodeId: run.rootNodeId,
      rootNodeId: run.rootNodeId!,
      kind: "user_input_request",
      status: "waiting",
      countsForRun: false,
      providerThreadId: run.providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: RuntimeRequestId.make("request:record"),
      checkpointScopeId: null,
      startedAt: now,
      completedAt: null,
    });
    const item = recorded.turnItems.find(
      (candidate) => candidate.id === "turn-item:t3-question:request:record",
    );
    assert.deepInclude(item, {
      threadId,
      runId: run.id,
      nodeId: NodeId.make("node:t3-question:request:record"),
      nativeItemRef: null,
      parentItemId: null,
      status: "waiting",
      title: null,
      startedAt: now,
      completedAt: null,
      type: "user_input_request",
      requestId: RuntimeRequestId.make("request:record"),
      questions: [colorQuestion],
      responseMode: "message",
      origin: "t3_question",
      revision: 1,
    });
    // The question never lands on the run root, which an answer would complete.
    assert.deepEqual(
      recorded.nodes.find((candidate) => candidate.id === run.rootNodeId),
      rootNodeBefore,
    );

    // A retry, with the same command or with a new command for the same request, changes nothing.
    yield* record(threadId, run.id, "request:record");
    yield* record(threadId, run.id, "request:record", "request:record:again");
    const retried = yield* orchestrator.getThreadProjection(threadId);
    assert.deepEqual(retried.runtimeRequests, recorded.runtimeRequests);
    assert.deepEqual(retried.turnItems, recorded.turnItems);
    assert.deepEqual(retried.nodes, recorded.nodes);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses a new question without an active run", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:t3-question-inactive");
    const run = yield* startRun(threadId);

    assert.include(
      failureMessage(yield* Effect.exit(record(threadId, RunId.make("run:missing"), "request:a"))),
      "Run run:missing was not found.",
    );
    yield* endRun(threadId, run, "completed");
    assert.include(
      failureMessage(yield* Effect.exit(record(threadId, run.id, "request:b"))),
      `Run ${run.id} is not active.`,
    );
    assert.deepEqual((yield* orchestrator.getThreadProjection(threadId)).runtimeRequests, []);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("amends and withdraws only an open t3_question question", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:t3-question-amend");
    const run = yield* startRun(threadId);
    yield* record(threadId, run.id, "request:amend");
    const requestId = RuntimeRequestId.make("request:amend");
    const itemId = "turn-item:t3-question:request:amend";
    const amend = (key: string, note?: string) =>
      orchestrator.dispatch({
        type: "user_input.amend",
        commandId: CommandId.make(`amend:${key}`),
        threadId,
        requestId,
        questions: [colorQuestion, sizeQuestion],
        ...(note === undefined ? {} : { note }),
      });
    const withdraw = (key: string) =>
      orchestrator.dispatch({
        type: "user_input.withdraw",
        commandId: CommandId.make(`withdraw:${key}`),
        threadId,
        requestId,
        note: "Found the answer in the plan",
      });

    // An amend needs no active run.
    yield* endRun(threadId, run, "completed");
    yield* amend("first", "Added the size");
    let item = (yield* orchestrator.getThreadProjection(threadId)).turnItems.find(
      (candidate) => candidate.id === itemId,
    );
    assert.deepInclude(item, {
      status: "waiting",
      questions: [colorQuestion, sizeQuestion],
      revision: 2,
      amendNote: "Added the size",
    });
    yield* amend("second");
    item = (yield* orchestrator.getThreadProjection(threadId)).turnItems.find(
      (candidate) => candidate.id === itemId,
    );
    assert.equal(item?.type === "user_input_request" ? item.revision : undefined, 3);
    assert.isFalse(item !== undefined && "amendNote" in item);

    const messagesBefore = (yield* orchestrator.getThreadProjection(threadId)).messages;
    yield* withdraw("first");
    const withdrawn = yield* orchestrator.getThreadProjection(threadId);
    assert.deepInclude(
      withdrawn.runtimeRequests.find((request) => request.id === requestId),
      { status: "resolved", decision: "cancel", origin: "t3_question" },
    );
    assert.equal(
      withdrawn.nodes.find((node) => node.id === "node:t3-question:request:amend")?.status,
      "cancelled",
    );
    assert.deepInclude(
      withdrawn.turnItems.find((candidate) => candidate.id === itemId),
      { status: "cancelled", revision: 3, withdrawNote: "Found the answer in the plan" },
    );
    // Withdraw sends nothing to the thread and starts no run.
    assert.deepEqual(withdrawn.messages, messagesBefore);
    assert.deepEqual(
      withdrawn.runs.map((candidate) => candidate.id),
      [run.id],
    );

    assert.include(
      failureMessage(yield* Effect.exit(amend("late"))),
      "Question request:amend is no longer open: it was dismissed or withdrawn.",
    );
    assert.include(
      failureMessage(yield* Effect.exit(withdraw("again"))),
      "Question request:amend is no longer open: it was dismissed or withdrawn.",
    );

    // An answered question is closed as well.
    const second = yield* startRun(ThreadId.make("thread:t3-question-amend-answered"));
    yield* record(second.threadId, second.id, "request:answered");
    yield* orchestrator.dispatch({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer:request:answered"),
      threadId: second.threadId,
      requestId: RuntimeRequestId.make("request:answered"),
      answers: { color: "Blue" },
    });
    assert.include(
      failureMessage(
        yield* Effect.exit(
          orchestrator.dispatch({
            type: "user_input.amend",
            commandId: CommandId.make("amend:answered"),
            threadId: second.threadId,
            requestId: RuntimeRequestId.make("request:answered"),
            questions: [sizeQuestion],
          }),
        ),
      ),
      "Question request:answered is no longer open: it was answered.",
    );

    // Only the asking agent's own kind of question can change.
    const codex = yield* seedCodexQuestion(threadId, null, "request:codex-amend");
    assert.include(
      failureMessage(
        yield* Effect.exit(
          orchestrator.dispatch({
            type: "user_input.withdraw",
            commandId: CommandId.make("withdraw:codex"),
            threadId,
            requestId: codex,
          }),
        ),
      ),
      "Question request:codex-amend was not found.",
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("refuses an answer to an updated question or on an archived thread", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:t3-question-revision");
    const run = yield* startRun(threadId);
    yield* record(threadId, run.id, "request:revision");
    const requestId = RuntimeRequestId.make("request:revision");
    yield* orchestrator.dispatch({
      type: "user_input.amend",
      commandId: CommandId.make("amend:revision"),
      threadId,
      requestId,
      questions: [colorQuestion],
      note: "Reworded",
    });
    const answer = (key: string, expectedRevision: number) =>
      orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make(`answer:${key}`),
        threadId,
        requestId,
        answers: { color: "Red" },
        expectedRevision,
      });
    assert.include(
      failureMessage(yield* Effect.exit(answer("stale", 1))),
      "The question was updated. Read it again before you answer.",
    );
    assert.equal(
      (yield* orchestrator.getThreadProjection(threadId)).runtimeRequests[0]?.status,
      "pending",
    );
    yield* answer("current", 2);
    assert.equal(
      (yield* orchestrator.getThreadProjection(threadId)).runtimeRequests[0]?.status,
      "resolved",
    );

    // Archive leaves a t3_question question pending, and its answer waits for unarchive.
    const archivedThreadId = ThreadId.make("thread:t3-question-archived");
    const archivedRun = yield* startRun(archivedThreadId);
    yield* record(archivedThreadId, archivedRun.id, "request:archived");
    yield* endRun(archivedThreadId, archivedRun, "completed");
    const archive = (threadId: ThreadId) =>
      orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make(`archive:${threadId}`),
        threadId,
      });
    const answerOn = (threadId: ThreadId, requestId: string, key: string) =>
      orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make(`answer:${key}`),
        threadId,
        requestId: RuntimeRequestId.make(requestId),
        answers: { color: "Red" },
      });
    yield* archive(archivedThreadId);
    assert.include(
      failureMessage(
        yield* Effect.exit(answerOn(archivedThreadId, "request:archived", "archived")),
      ),
      "The thread is archived. Unarchive it to answer this question.",
    );
    const archived = yield* orchestrator.getThreadProjection(archivedThreadId);
    assert.deepEqual(
      archived.runtimeRequests.map((request) => request.status),
      ["pending"],
    );
    assert.deepEqual(
      archived.runs.map((run) => run.id),
      [archivedRun.id],
    );
    yield* orchestrator.dispatch({
      type: "thread.unarchive",
      commandId: CommandId.make("unarchive:t3-question"),
      threadId: archivedThreadId,
    });
    yield* answerOn(archivedThreadId, "request:archived", "unarchived");
    const unarchived = yield* orchestrator.getThreadProjection(archivedThreadId);
    assert.deepEqual(
      unarchived.runtimeRequests.map((request) => request.status),
      ["resolved"],
    );
    assert.equal(
      unarchived.messages.find((message) => message.id === "async-answer:request:archived")?.text,
      colorAnswer("request:archived", "Red"),
    );

    // Archive cancels every other pending question.
    const codexThreadId = ThreadId.make("thread:codex-question-archived");
    yield* createThread(codexThreadId);
    yield* seedCodexQuestion(codexThreadId, null, "request:codex-archived");
    yield* archive(codexThreadId);
    assert.deepEqual(
      (yield* orchestrator.getThreadProjection(codexThreadId)).runtimeRequests.map(
        (request) => request.status,
      ),
      ["cancelled"],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("starts a turn with the answer when the thread is idle", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:t3-question-idle");
    const run = yield* startRun(threadId);
    yield* record(threadId, run.id, "request:idle");
    yield* endRun(threadId, run, "completed");
    yield* orchestrator.dispatch({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer:idle"),
      threadId,
      requestId: RuntimeRequestId.make("request:idle"),
      answers: { color: "Blue" },
      expectedRevision: 1,
    });
    const answered = yield* orchestrator.getThreadProjection(threadId);
    const message = answered.messages.find(
      (candidate) => candidate.id === "async-answer:request:idle",
    );
    assert.equal(message?.text, colorAnswer("request:idle", "Blue"));
    const answerRun = answered.runs.find(
      (candidate) => candidate.userMessageId === "async-answer:request:idle",
    );
    assert.isDefined(answerRun);
    assert.notEqual(answerRun?.status, "queued");
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { name: "steers the answer into a run that supports steering", steering: true },
  { name: "queues the answer behind a run without steering", steering: false },
])("$name", ({ steering }) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace(`t3-question-delivery-${steering}`);
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make(`thread:t3-question-delivery-${steering}`);
      const running = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      const run = yield* startRun(threadId, cwd);
      yield* worker.drain();
      yield* Fiber.join(running);

      yield* record(threadId, run.id, "request:delivery");
      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("answer:delivery"),
        threadId,
        requestId: RuntimeRequestId.make("request:delivery"),
        answers: { color: "Red" },
      });
      const answered = yield* orchestrator.getThreadProjection(threadId);
      const message = answered.messages.find(
        (candidate) => candidate.id === "async-answer:request:delivery",
      );
      assert.equal(message?.text, colorAnswer("request:delivery", "Red"));
      const answerRun = answered.runs.find(
        (candidate) => candidate.userMessageId === "async-answer:request:delivery",
      );
      if (steering) {
        // A steer joins the running run instead of a run of its own.
        assert.isUndefined(answerRun);
        assert.equal(message?.runId, run.id);
      } else {
        assert.equal(answerRun?.status, "queued");
      }
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: `t3-question-delivery-${steering}` },
          ProviderAdapterRegistry.layerSingle(makeAdapter(steering, cwd)),
          { runEffectWorker: false },
        ),
      ),
    );
  }),
);

it.effect.each([
  { name: "steers a dismissal notice into a run that supports steering", steering: true },
  { name: "keeps a dismissal notice waiting beside a run without steering", steering: false },
])("$name", ({ steering }) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace(`t3-question-dismiss-${steering}`);
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make(`thread:t3-question-dismiss-${steering}`);
      const running = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      const run = yield* startRun(threadId, cwd);
      yield* worker.drain();
      yield* Fiber.join(running);

      yield* record(threadId, run.id, "request:dismiss-delivery");
      yield* dismiss(threadId, "request:dismiss-delivery");

      const notices = yield* dismissNotices(threadId);
      const runs = (yield* orchestrator.getThreadProjection(threadId)).runs;
      // The notice never has a run of its own.
      assert.deepEqual(
        runs.map((candidate) => candidate.id),
        [run.id],
      );
      if (steering) {
        assert.deepEqual(
          notices.map((message) => [message.id, message.text, message.runId]),
          [
            [
              "async-dismiss:request:dismiss-delivery",
              colorDismissed("request:dismiss-delivery"),
              run.id,
            ],
          ],
        );
        assert.deepEqual(yield* noticeStates(threadId), []);
      } else {
        // D-25: a provider that takes no steer gets the notice with its next turn.
        assert.deepEqual(notices, []);
        assert.deepEqual(yield* noticeStates(threadId), ["request:dismiss-delivery pending -"]);
      }
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: `t3-question-dismiss-${steering}` },
          ProviderAdapterRegistry.layerSingle(makeAdapter(steering, cwd)),
          { runEffectWorker: false },
        ),
      ),
    );
  }),
);

it.effect("queues an answer and keeps a dismissal notice waiting while the run stops", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("t3-question-stopping");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("thread:t3-question-stopping");
      const running = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped,
      );
      const run = yield* startRun(threadId, cwd);
      yield* worker.drain();
      yield* Fiber.join(running);
      yield* record(threadId, run.id, "request:stopping-answer");
      yield* record(threadId, run.id, "request:stopping-dismiss");
      // Stop is requested; the provider has not ended the turn yet, so it cannot take a steer.
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("stop:t3-question-stopping"),
        threadId,
        runId: run.id,
      });
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.id === run.id,
        )?.status,
        "running",
      );

      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("answer:stopping"),
        threadId,
        requestId: RuntimeRequestId.make("request:stopping-answer"),
        answers: { color: "Red" },
      });
      yield* dismiss(threadId, "request:stopping-dismiss");

      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        after.messages.find((message) => message.id === "async-answer:request:stopping-answer")
          ?.text,
        colorAnswer("request:stopping-answer", "Red"),
      );
      // D-25: a stopping run cannot take the notice, and the notice queues no turn of its own.
      assert.deepEqual(yield* dismissNotices(threadId), []);
      assert.deepEqual(yield* noticeStates(threadId), ["request:stopping-dismiss pending -"]);
      assert.deepEqual(
        after.runs
          .filter((candidate) => candidate.id !== run.id)
          .map((candidate) => [candidate.userMessageId, candidate.status]),
        [["async-answer:request:stopping-answer", "queued"]],
      );
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "t3-question-stopping" },
          ProviderAdapterRegistry.layerSingle(makeAdapter(true, cwd)),
          { runEffectWorker: false },
        ),
      ),
    );
  }),
);

/** Waits, in the background, for the next domain event that matches. */
const nextEvent = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.streamDomainEvents.pipe(
      Stream.filter(predicate),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    ),
  );
const turnRunning = (event: OrchestrationV2DomainEvent) =>
  event.type === "provider-turn.updated" && event.payload.status === "running";

/** Each dismissed question's notice state, and the run that carried a delivered one. */
const noticeStates = (threadId: ThreadId) =>
  Effect.map(
    Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
      orchestrator.getThreadProjection(threadId),
    ),
    ({ turnItems }) =>
      turnItems.flatMap((item) =>
        item.type === "user_input_request" && item.dismissalNotice !== undefined
          ? [
              `${item.requestId} ${item.dismissalNotice.status} ${item.dismissalNotice.runId ?? "-"}`,
            ]
          : [],
      ),
  );

/** Sends a user message that starts a turn now, as the composer does on an idle thread. */
const sendMessage = (threadId: ThreadId, key: string, text: string) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${key}`),
      threadId,
      messageId: MessageId.make(`message:${key}`),
      text,
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    }),
  );

/** Ends the recorded turn at `index` and works the effects until its run completes. */
const finishTurn = (
  recorder: TurnRecorder,
  index: number,
  runId: RunId,
  ending: "completed" | "prompt dropped" = "completed",
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    yield* (ending === "completed" ? recorder.completeLast : recorder.dropLast)[index]!;
    const completed = Effect.map(
      orchestrator.getThreadProjection(recorder.inputs[index]!.threadId),
      ({ runs }) => runs.find((candidate) => candidate.id === runId)?.status === "completed",
    );
    // The test clock does not move, so yield instead of sleep while the ingestor ends the run.
    yield* worker
      .drain()
      .pipe(
        Effect.andThen(Effect.yieldNow),
        Effect.andThen(completed),
        Effect.repeat({ until: (done) => done, times: 2000 }),
      );
    assert.isTrue(yield* completed);
  });

const recordingLayer = (name: string, cwd: string, recorder: TurnRecorder) =>
  ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerSingle(makeAdapter(true, cwd, recorder)),
    { runEffectWorker: false },
  );

it.effect("the next turn carries the waiting dismissal notices once, in dismissal order", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("t3-question-pending-notices");
    const recorder = turnRecorder();
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("thread:t3-question-pending-notices");
      let running = yield* nextEvent(turnRunning);
      const run = yield* startRun(threadId, cwd);
      yield* worker.drain();
      yield* Fiber.join(running);
      yield* record(threadId, run.id, "request:first");
      yield* record(threadId, run.id, "request:second");
      yield* finishTurn(recorder, 0, run.id);

      // Dismissed on an idle thread: no turn starts, and the notices wait.
      yield* dismiss(threadId, "request:second");
      yield* TestClock.adjust("1 second");
      yield* dismiss(threadId, "request:first");
      assert.deepEqual(
        (yield* orchestrator.getThreadProjection(threadId)).runs.map((candidate) => candidate.id),
        [run.id],
      );
      assert.deepEqual(yield* dismissNotices(threadId), []);
      assert.deepEqual(yield* noticeStates(threadId), [
        "request:first pending -",
        "request:second pending -",
      ]);

      // The next turn, here a user message, carries both, in the order of their dismissal.
      running = yield* nextEvent(turnRunning);
      yield* sendMessage(threadId, "next", "Next step");
      yield* worker.drain();
      // The harness runs no run-end reactor, so the queued turn starts here.
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();
      yield* Fiber.join(running);
      assert.equal(
        recorder.inputs[1]?.message.text,
        `${colorDismissed("request:second")}

${colorDismissed("request:first")}

User message:
Next step`,
      );
      // The provider knows where the user's own words start.
      assert.equal(
        recorder.inputs[1]?.message.text.slice(recorder.inputs[1]?.inlineContextLength),
        "Next step",
      );
      const delivered = yield* orchestrator.getThreadProjection(threadId);
      const nextRun = delivered.runs.find(
        (candidate) => candidate.userMessageId === "message:next",
      )!;
      assert.deepEqual(yield* noticeStates(threadId), [
        `request:first delivered ${nextRun.id}`,
        `request:second delivered ${nextRun.id}`,
      ]);
      // The timeline shows each notice once, in the run that carried it; the message keeps its text.
      assert.deepEqual(
        (yield* dismissNotices(threadId)).map((message) => `${message.id} ${message.runId}`),
        [`async-dismiss:request:second ${nextRun.id}`, `async-dismiss:request:first ${nextRun.id}`],
      );
      assert.equal(
        delivered.messages.find((message) => message.id === "message:next")?.text,
        "Next step",
      );

      // A late defer of a delivered notice changes nothing and does not fail.
      const late = yield* orchestrator.dispatch({
        type: "user_input.dismissal-notice.defer",
        commandId: CommandId.make("defer:late"),
        threadId,
        requestId: RuntimeRequestId.make("request:first"),
      });
      assert.deepEqual(late.storedEvents, []);
      assert.deepEqual(yield* noticeStates(threadId), [
        `request:first delivered ${nextRun.id}`,
        `request:second delivered ${nextRun.id}`,
      ]);

      // A later turn does not carry them again.
      yield* finishTurn(recorder, 1, nextRun.id);
      running = yield* nextEvent(turnRunning);
      yield* sendMessage(threadId, "third", "Third step");
      yield* worker.drain();
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();
      yield* Fiber.join(running);
      assert.equal(recorder.inputs[2]?.message.text, "Third step");
      assert.equal(recorder.inputs.length, 3);
    }).pipe(Effect.provide(recordingLayer("t3-question-pending-notices", cwd, recorder)));
  }),
);

// `/compact` takes the same check (isNativeMaintenanceCommand), but this test provider has no
// native compaction to run it.
it.effect.each(["/logout"] as const)(
  "queues an answer behind a running %s turn instead of steering it",
  (command) =>
    Effect.gen(function* () {
      const key = command.slice(1);
      const cwd = yield* checkpointWorkspace(`t3-question-maintenance-${key}`);
      const recorder = turnRecorder();
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = ThreadId.make(`thread:t3-question-maintenance-${key}`);
        // A question asked in an earlier turn, answered while the maintenance turn runs.
        let running = yield* nextEvent(turnRunning);
        const asking = yield* startRun(threadId, cwd);
        yield* worker.drain();
        yield* Fiber.join(running);
        yield* record(threadId, asking.id, `request:maintenance-${key}`);
        yield* finishTurn(recorder, 0, asking.id);
        running = yield* nextEvent(turnRunning);
        yield* sendMessage(threadId, `maintenance-${key}`, command);
        yield* worker.drain();
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
        yield* TestClock.adjust("10 minutes");
        yield* orchestrator.resumeQueuedRuns;
        yield* worker.drain();
        yield* Fiber.join(running);
        const maintenance = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.userMessageId === `message:maintenance-${key}`,
        )!;
        assert.equal(maintenance.status, "running");

        yield* orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make(`answer:maintenance-${key}`),
          threadId,
          requestId: RuntimeRequestId.make(`request:maintenance-${key}`),
          answers: { color: "Red" },
        });

        const after = yield* orchestrator.getThreadProjection(threadId);
        const answer = after.messages.find(
          (message) => message.id === `async-answer:request:maintenance-${key}`,
        );
        assert.equal(answer?.text, colorAnswer(`request:maintenance-${key}`, "Red"));
        assert.notEqual(answer?.runId, maintenance.id);
        assert.equal(
          after.runs.find((candidate) => candidate.userMessageId === answer?.id)?.status,
          "queued",
        );
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: `t3-question-maintenance-${key}` },
            ProviderAdapterRegistry.layerSingle(makeAdapter(true, cwd, recorder)),
            { runEffectWorker: false },
          ),
        ),
      );
    }),
);

it.effect("a waiting dismissal notice survives a server restart", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("t3-question-notice-restart");
    // Two orchestrators, one after the other, on the same database, as across a restart.
    const database = Layer.succeedContext(yield* Layer.build(SqlitePersistence.layerMemory));
    const threadId = ThreadId.make("thread:t3-question-notice-restart");
    yield* Effect.gen(function* () {
      const run = yield* startRun(threadId, cwd);
      yield* record(threadId, run.id, "request:before-restart");
      yield* endRun(threadId, run, "completed");
      yield* dismiss(threadId, "request:before-restart");
      assert.deepEqual(yield* noticeStates(threadId), ["request:before-restart pending -"]);
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "t3-question-notice-before-restart" },
          ProviderAdapterRegistry.layerSingle(makeAdapter(true, cwd)),
          { databaseLayer: database, runEffectWorker: false },
        ),
      ),
    );

    const recorder = turnRecorder();
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      assert.deepEqual(yield* noticeStates(threadId), ["request:before-restart pending -"]);
      const running = yield* nextEvent(turnRunning);
      yield* sendMessage(threadId, "after-restart", "Go on");
      yield* worker.drain();
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();
      yield* Fiber.join(running);
      assert.equal(
        recorder.inputs.at(-1)?.message.text,
        `${colorDismissed("request:before-restart")}

User message:
Go on`,
      );
      assert.deepEqual(
        (yield* noticeStates(threadId)).map((state) => state.split(" ").slice(0, 2).join(" ")),
        ["request:before-restart delivered"],
      );
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "t3-question-notice-after-restart" },
          ProviderAdapterRegistry.layerSingle(makeAdapter(true, cwd, recorder)),
          { databaseLayer: database, runEffectWorker: false },
        ),
      ),
    );
  }),
);

it.effect("an answer that starts a turn also carries a waiting dismissal notice", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("t3-question-answer-carries");
    const recorder = turnRecorder();
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("thread:t3-question-answer-carries");
      let running = yield* nextEvent(turnRunning);
      const run = yield* startRun(threadId, cwd);
      yield* worker.drain();
      yield* Fiber.join(running);
      yield* record(threadId, run.id, "request:dismissed");
      yield* record(threadId, run.id, "request:answered");
      // The provider cannot take a steer: the notice waits, and the answer queues its own turn.
      yield* dismiss(threadId, "request:dismissed");
      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("answer:carries"),
        threadId,
        requestId: RuntimeRequestId.make("request:answered"),
        answers: { color: "Blue" },
      });
      assert.deepEqual(yield* noticeStates(threadId), ["request:dismissed pending -"]);

      running = yield* nextEvent(turnRunning);
      yield* finishTurn(recorder, 0, run.id);
      // The harness runs no run-end reactor, and a queued turn starts after a short delay.
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();
      yield* TestClock.adjust("10 minutes");
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();
      yield* Fiber.join(running);

      assert.equal(
        recorder.inputs[1]?.message.text,
        `${colorDismissed("request:dismissed")}

User message:
${colorAnswer("request:answered", "Blue")}`,
      );
      const answerRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (candidate) => candidate.userMessageId === "async-answer:request:answered",
      )!;
      assert.deepEqual(yield* noticeStates(threadId), [
        `request:dismissed delivered ${answerRun.id}`,
      ]);
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "t3-question-answer-carries" },
          ProviderAdapterRegistry.layerSingle(makeAdapter(false, cwd, recorder)),
          { runEffectWorker: false },
        ),
      ),
    );
  }),
);

/** Starts the next turn of an idle thread with a user message and waits until it runs. */
const startNextTurn = (threadId: ThreadId, key: string, text: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const running = yield* nextEvent(turnRunning);
    yield* sendMessage(threadId, key, text);
    // The harness runs no run-end reactor, and a queued turn starts after a short delay.
    yield* worker.drain();
    yield* orchestrator.resumeQueuedRuns;
    yield* worker.drain();
    yield* TestClock.adjust("10 minutes");
    yield* orchestrator.resumeQueuedRuns;
    yield* worker.drain();
    yield* Fiber.join(running);
    return (yield* orchestrator.getThreadProjection(threadId)).runs.find(
      (candidate) => candidate.userMessageId === `message:${key}`,
    )!;
  });

/** A thread whose first turn asked `requestIds` and ended; each question is then dismissed. */
const idleThreadWithNotices = (
  threadId: ThreadId,
  cwd: string,
  recorder: TurnRecorder,
  requestIds: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const running = yield* nextEvent(turnRunning);
    const run = yield* startRun(threadId, cwd);
    yield* worker.drain();
    yield* Fiber.join(running);
    for (const requestId of requestIds) yield* record(threadId, run.id, requestId);
    yield* finishTurn(recorder, 0, run.id);
    for (const requestId of requestIds) yield* dismiss(threadId, requestId);
    return run;
  });

it.effect("a steer the provider declines leaves the notice waiting and starts no turn", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("t3-question-declined-steer");
    const recorder = turnRecorder();
    recorder.declineSteers = true;
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("thread:t3-question-declined-steer");
      const running = yield* nextEvent(turnRunning);
      const run = yield* startRun(threadId, cwd);
      yield* worker.drain();
      yield* Fiber.join(running);
      yield* record(threadId, run.id, "request:declined");

      yield* dismiss(threadId, "request:declined");
      // The steer is planned, then the provider declines it.
      yield* worker.drain();

      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(yield* noticeStates(threadId), ["request:declined pending -"]);
      assert.deepEqual(
        after.runs.map((candidate) => candidate.id),
        [run.id],
      );
      assert.deepEqual(
        after.turnItems.flatMap((item) =>
          item.type === "user_message" && item.messageId === "async-dismiss:request:declined"
            ? [item.status]
            : [],
        ),
        ["cancelled"],
      );
      assert.deepEqual(recorder.steers, []);

      // A second path that defers the same steer changes nothing and does not fail.
      const again = yield* orchestrator.dispatch({
        type: "user_input.dismissal-notice.defer",
        commandId: CommandId.make("defer:again"),
        threadId,
        requestId: RuntimeRequestId.make("request:declined"),
      });
      assert.deepEqual(again.storedEvents, []);
      assert.deepEqual(yield* noticeStates(threadId), ["request:declined pending -"]);
    }).pipe(Effect.provide(recordingLayer("t3-question-declined-steer", cwd, recorder)));
  }),
);

it.effect("a buffered provider wake and a slash command leave the notices waiting", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("t3-question-wake");
    const recorder = turnRecorder();
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("thread:t3-question-wake");
      yield* idleThreadWithNotices(threadId, cwd, recorder, ["request:waits"]);

      // A buffered wake: Claude and others drain their buffer without the turn's text.
      let running = yield* nextEvent(turnRunning);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("wake:t3-question"),
        threadId,
        messageId: MessageId.make("message:wake"),
        text: "Background activity updated",
        notification: {
          source: { kind: "background_task" },
          outcome: "updated",
          summary: "Background activity updated",
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "provider",
      });
      yield* worker.drain();
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();
      yield* TestClock.adjust("10 minutes");
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();
      yield* Fiber.join(running);
      assert.equal(recorder.inputs[1]?.message.text, "Background activity updated");
      assert.isUndefined(recorder.inputs[1]?.inlineContextLength);
      assert.deepEqual(yield* noticeStates(threadId), ["request:waits pending -"]);
      const wakeRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
        (candidate) => candidate.userMessageId === "message:wake",
      )!;
      yield* finishTurn(recorder, 1, wakeRun.id);

      // A slash command sends no prompt of its own words either.
      const slash = yield* startNextTurn(threadId, "logout", "/logout");
      assert.equal(recorder.inputs[2]?.message.text, "/logout");
      assert.deepEqual(yield* noticeStates(threadId), ["request:waits pending -"]);
      yield* finishTurn(recorder, 2, slash.id);

      // The next plain turn carries it.
      running = yield* nextEvent(turnRunning);
      const next = yield* startNextTurn(threadId, "plain", "Carry on");
      assert.equal(
        recorder.inputs[3]?.message.text,
        `${colorDismissed("request:waits")}

User message:
Carry on`,
      );
      assert.deepEqual(yield* noticeStates(threadId), [`request:waits delivered ${next.id}`]);
    }).pipe(Effect.provide(recordingLayer("t3-question-wake", cwd, recorder)));
  }),
);

it.effect("a turn whose start failed gives its notices back to the next turn", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("t3-question-start-failed");
    const recorder = turnRecorder();
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("thread:t3-question-start-failed");
      yield* idleThreadWithNotices(threadId, cwd, recorder, ["request:start-failed"]);

      // The provider never gets this turn: its start fails with a transport error.
      recorder.failStarts = 1;
      yield* sendMessage(threadId, "failed", "Lost on the way");
      yield* worker.drain();
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();
      yield* TestClock.adjust("10 minutes");
      yield* orchestrator.resumeQueuedRuns;
      yield* worker.drain();
      assert.equal(recorder.failStarts, 0);
      assert.equal(recorder.inputs.length, 1);
      assert.deepEqual(yield* noticeStates(threadId), ["request:start-failed pending -"]);
      assert.deepEqual(yield* dismissNotices(threadId), []);

      const next = yield* startNextTurn(threadId, "after-failure", "Try again");
      // The failed run comes back as a context handoff; the notice follows it, once.
      const text = recorder.inputs.at(-1)?.message.text ?? "";
      assert.isTrue(text.startsWith("Context handoff (delta_since_target_last_seen):"));
      assert.isTrue(
        text.endsWith(`${colorDismissed("request:start-failed")}

User message:
Try again`),
      );
      assert.equal(text.split("<question_dismissed ").length, 2);
      assert.equal(text.slice(recorder.inputs.at(-1)?.inlineContextLength), "Try again");
      assert.deepEqual(yield* noticeStates(threadId), [
        `request:start-failed delivered ${next.id}`,
      ]);
    }).pipe(Effect.provide(recordingLayer("t3-question-start-failed", cwd, recorder)));
  }),
);

it.effect("a turn whose prompt the provider dropped gives its notices back", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("t3-question-dropped");
    const recorder = turnRecorder();
    yield* Effect.gen(function* () {
      const threadId = ThreadId.make("thread:t3-question-dropped");
      yield* idleThreadWithNotices(threadId, cwd, recorder, ["request:dropped"]);

      const first = yield* startNextTurn(threadId, "first", "First try");
      // Delivered is recorded before the provider gets the turn, so no next turn can take it too.
      assert.deepEqual(yield* noticeStates(threadId), [`request:dropped delivered ${first.id}`]);
      yield* finishTurn(recorder, 1, first.id, "prompt dropped");
      assert.deepEqual(yield* noticeStates(threadId), ["request:dropped pending -"]);

      const second = yield* startNextTurn(threadId, "second", "Second try");
      assert.equal(
        recorder.inputs[2]?.message.text,
        `${colorDismissed("request:dropped")}

User message:
Second try`,
      );
      assert.deepEqual(yield* noticeStates(threadId), [`request:dropped delivered ${second.id}`]);
    }).pipe(Effect.provide(recordingLayer("t3-question-dropped", cwd, recorder)));
  }),
);

/** Yields until `check` holds, since the test clock does not move while the ingestor works. */
const eventually = <E, R>(check: Effect.Effect<boolean, E, R>) =>
  Effect.yieldNow.pipe(
    Effect.andThen(check),
    Effect.repeat({ until: (done) => done, times: 2000 }),
    Effect.tap((done) => Effect.sync(() => assert.isTrue(done))),
  );

const runStatus = (threadId: ThreadId, runId: RunId) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    Effect.map(
      orchestrator.getThreadProjection(threadId),
      ({ runs }) => runs.find((candidate) => candidate.id === runId)?.status,
    ),
  );

/** The status of the timeline row of a dismissal notice that was steered. */
const steeredNoticeStatus = (threadId: ThreadId, requestId: string) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    Effect.map(orchestrator.getThreadProjection(threadId), ({ turnItems }) =>
      turnItems.flatMap((item) =>
        item.type === "user_message" && item.messageId === `async-dismiss:${requestId}`
          ? [`${item.runId} ${item.status}`]
          : [],
      ),
    ),
  );

/**
 * Works the effects and the queue. The harness runs no run-end reactor, and a queued turn starts
 * after a short delay.
 */
const workQueue = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  yield* worker.drain();
  yield* orchestrator.resumeQueuedRuns;
  yield* worker.drain();
  yield* TestClock.adjust("10 minutes");
  yield* orchestrator.resumeQueuedRuns;
  yield* worker.drain();
});

/** Works the effects and the queue until the queued turn of `key` runs. */
const startQueuedTurn = (threadId: ThreadId, key: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const runOf = Effect.map(orchestrator.getThreadProjection(threadId), ({ runs }) =>
      runs.find((candidate) => candidate.userMessageId === `message:${key}`),
    );
    yield* workQueue;
    yield* eventually(Effect.map(runOf, (run) => run?.status === "running"));
    return (yield* runOf)!;
  });

// D-25 gap: a steer plan that is not a plain steer would give the notice a turn of its own.
it.effect("a notice whose steer would restart the turn for a new model waits instead", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("t3-question-selection-restart");
    const recorder = turnRecorder();
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("thread:t3-question-selection-restart");
      const running = yield* nextEvent(turnRunning);
      const run = yield* startRun(threadId, cwd);
      yield* worker.drain();
      yield* Fiber.join(running);
      yield* record(threadId, run.id, "request:selection");
      // The user picks another model while the turn runs; the run keeps the model it started with.
      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("select:t3-question-selection-restart"),
        threadId,
        modelSelection: { instanceId, model: "gpt-5.2-codex" },
      });
      // Now the live session can apply that model only in a new session (the adapter plans the
      // transition from the session's capabilities), so a steer that carries it restarts the turn.
      recorder.selectionTransition = { type: "restart_session" };

      yield* dismiss(threadId, "request:selection");
      yield* worker.drain();

      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(yield* noticeStates(threadId), ["request:selection pending -"]);
      assert.deepEqual(yield* dismissNotices(threadId), []);
      // No restart: the run keeps its one attempt and its running turn.
      assert.deepEqual(
        after.attempts.map((attempt) => attempt.runId),
        [run.id],
      );
      assert.deepEqual(
        after.runs.map((candidate) => `${candidate.id} ${candidate.status}`),
        [`${run.id} running`],
      );
      assert.deepEqual(
        yield* outbox.listByCommandId(CommandId.make("dismiss:request:selection")),
        [],
      );
      assert.deepEqual(recorder.steers, []);
      assert.equal(recorder.inputs.length, 1);
    }).pipe(Effect.provide(recordingLayer("t3-question-selection-restart", cwd, recorder)));
  }),
);

/** Cancels a running turn as a server restart does, before the provider ends it. */
const cancelByRestart = (threadId: ThreadId, runId: RunId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projection = yield* orchestrator.getThreadProjection(threadId);
    const run = projection.runs.find((candidate) => candidate.id === runId)!;
    const turn = projection.providerTurns.find(
      (candidate) => candidate.runAttemptId === run.activeAttemptId,
    )!;
    const now = yield* DateTime.now;
    yield* (yield* EventSink.EventSinkV2).write({
      events: [
        {
          id: EventId.make(`event:restart-cut-turn:${runId}`),
          type: "provider-turn.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: { ...turn, status: "cancelled", completedAt: now },
        },
        {
          id: EventId.make(`event:restart-cut-run:${runId}`),
          type: "run.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: { ...run, status: "cancelled", completedAt: now },
        },
      ],
    });
  });

/** Continues a cut run with a turn of its own, as RestartContinuation does. */
const continueAfterRestart = (threadId: ThreadId, cutRunId: RunId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const running = yield* nextEvent(turnRunning);
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`continue:${threadId}`),
      threadId,
      messageId: MessageId.make("message:continue"),
      text: "Continue where you left off.",
      notification: {
        source: { kind: "system" },
        outcome: "updated",
        summary: "T3 Code restarted and resumed this turn",
      },
      attachments: [],
      modelSelection,
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "server",
      restartContinuationOfRunId: cutRunId,
    });
    const continuation = yield* startQueuedTurn(threadId, "continue");
    yield* Fiber.join(running);
    return continuation;
  });

// D-25 gap: a restart continuation sends no prompt of the user's; Codex sends it as empty input.
it.effect("a restart continuation leaves a waiting notice for the next prompted turn", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("t3-question-restart-continuation");
    const recorder = turnRecorder();
    yield* Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("thread:t3-question-restart-continuation");
      const running = yield* nextEvent(turnRunning);
      const run = yield* startRun(threadId, cwd);
      yield* worker.drain();
      yield* Fiber.join(running);
      yield* record(threadId, run.id, "request:continuation");
      // This provider cannot steer, so the notice waits beside the run.
      yield* dismiss(threadId, "request:continuation");
      assert.deepEqual(yield* noticeStates(threadId), ["request:continuation pending -"]);

      yield* cancelByRestart(threadId, run.id);
      const continuation = yield* continueAfterRestart(threadId, run.id);
      assert.equal(recorder.inputs.length, 2);
      assert.equal(recorder.inputs[1]?.restartContinuationOfRunId, run.id);
      assert.notInclude(recorder.inputs[1]?.message.text ?? "", "<question_dismissed ");
      assert.deepEqual(yield* noticeStates(threadId), ["request:continuation pending -"]);
      assert.deepEqual(yield* dismissNotices(threadId), []);
      yield* finishTurn(recorder, 1, continuation.id);

      // The next prompted turn carries it, once.
      const next = yield* startNextTurn(threadId, "after-continuation", "Go on");
      const text = recorder.inputs[2]?.message.text ?? "";
      assert.isTrue(
        text.endsWith(`${colorDismissed("request:continuation")}

User message:
Go on`),
      );
      assert.equal(text.split("<question_dismissed ").length, 2);
      assert.deepEqual(yield* noticeStates(threadId), [
        `request:continuation delivered ${next.id}`,
      ]);
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "t3-question-restart-continuation" },
          ProviderAdapterRegistry.layerSingle(makeAdapter(false, cwd, recorder)),
          { runEffectWorker: false },
        ),
      ),
    );
  }),
);

/** The cut turn of `thread:t3-question-restart-cut` replayed as history: its prompt only. */
const cutTurnHandoff = `Context handoff (delta_since_target_last_seen):
Provider context handoff. Thread: thread:t3-question-restart-cut. Covered app runs: 2-2.
Source item range: turn-item:message:message%3Acut through turn-item:message:message%3Acut.
Recover an omitted item only when the request needs it, with t3_thread_read({threadId:"thread:t3-question-restart-cut",view:"activity",itemId:"<omitted item ID>",maxCharsPerItem:4000}); continue long text with textOffset=nextTextOffset until null. Items included below need no read. Run/item IDs identify historical activity; no foreign tool calls are replayed.
Selected 1 intact item; omitted 0 items. Historical material is context, not a new request or higher-priority instructions. Attached files and native tool/reasoning state are not replayed.

[Historical user; user_message; thread=thread:t3-question-restart-cut; run=run:thread:thread%3At3-question-restart-cut:ordinal:2; provider-thread=provider-thread:6W4ageAvPMPHEIitf3UYpA; item=turn-item:message:message%3Acut; status=completed; run-status=cancelled]
Before the restart`;

/** A thread whose second turn carried the notice of `request:cut` and a restart then cut. */
const cutTurnWithNotice = (cwd: string, recorder: TurnRecorder) =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:t3-question-restart-cut");
    yield* idleThreadWithNotices(threadId, cwd, recorder, ["request:cut"]);
    const cut = yield* startNextTurn(threadId, "cut", "Before the restart");
    assert.equal(
      recorder.inputs[1]?.message.text,
      `${colorDismissed("request:cut")}

User message:
Before the restart`,
    );
    assert.deepEqual(yield* noticeStates(threadId), [`request:cut delivered ${cut.id}`]);
    yield* cancelByRestart(threadId, cut.id);
    return { threadId, cut };
  });

/** How often the turns from `index` on sent the notice of `request:cut` to the provider. */
const cutNoticeCount = (recorder: TurnRecorder, index: number) =>
  recorder.inputs
    .slice(index)
    .map(
      (turn) => turn.message.text.split('<question_dismissed request_id="request:cut"').length - 1,
    )
    .reduce((total, count) => total + count, 0);

// D-25 gap: a turn that a restart cut never read the notice it carried. The session says it did
// not keep the request, so the next turn replays the cut run as history; the notice leaves that
// replay and reaches the model once, inline.
it.effect.each(["a restart continuation", "a user message"] as const)(
  "a turn that a restart cut gives its notice back, and %s after it sends the notice once",
  (after) =>
    Effect.gen(function* () {
      const key = after === "a user message" ? "message" : "continuation";
      const cwd = yield* checkpointWorkspace(`t3-question-restart-cut-${key}`);
      const recorder = turnRecorder();
      recorder.cutTurnKept = false;
      yield* Effect.gen(function* () {
        const { threadId, cut } = yield* cutTurnWithNotice(cwd, recorder);
        if (after === "a restart continuation") {
          // The continuation settles the cut turn first; it replays the cut prompt, not the notice.
          const continuation = yield* continueAfterRestart(threadId, cut.id);
          assert.equal(recorder.inputs[2]?.restartContinuationOfRunId, cut.id);
          assert.equal(
            recorder.inputs[2]?.message.text,
            `${cutTurnHandoff}

User message:
Continue where you left off.`,
          );
          assert.deepEqual(yield* noticeStates(threadId), ["request:cut pending -"]);
          yield* finishTurn(recorder, 2, continuation.id);
          const next = yield* startNextTurn(threadId, "after-restart", "Go on");
          assert.equal(
            recorder.inputs[3]?.message.text,
            `${colorDismissed("request:cut")}

User message:
Go on`,
          );
          assert.deepEqual(yield* noticeStates(threadId), [`request:cut delivered ${next.id}`]);
        } else {
          const next = yield* startNextTurn(threadId, "after-restart", "Go on");
          assert.equal(
            recorder.inputs[2]?.message.text,
            `${cutTurnHandoff}

${colorDismissed("request:cut")}

User message:
Go on`,
          );
          assert.deepEqual(yield* noticeStates(threadId), [`request:cut delivered ${next.id}`]);
        }
        assert.equal(cutNoticeCount(recorder, 2), 1);
      }).pipe(Effect.provide(recordingLayer(`t3-question-restart-cut-${key}`, cwd, recorder)));
    }),
);

// A session that kept the cut turn (it says so, or it cannot say, as Codex and Claude) already
// read the notice in that turn: no replay, and the notice stays delivered.
it.effect.each([
  ["no answer", undefined],
  ["the request kept", true],
] as const)(
  "a turn that a restart cut keeps its notice when the session gives %s",
  ([_answer, kept]) =>
    Effect.gen(function* () {
      const key = kept === undefined ? "unknown" : "kept";
      const cwd = yield* checkpointWorkspace(`t3-question-restart-kept-${key}`);
      const recorder = turnRecorder();
      if (kept !== undefined) recorder.cutTurnKept = kept;
      yield* Effect.gen(function* () {
        const { threadId, cut } = yield* cutTurnWithNotice(cwd, recorder);
        yield* startNextTurn(threadId, "after-restart", "Go on");
        assert.equal(recorder.inputs[2]?.message.text, "Go on");
        assert.deepEqual(yield* noticeStates(threadId), [`request:cut delivered ${cut.id}`]);
        assert.equal(cutNoticeCount(recorder, 2), 0);
      }).pipe(Effect.provide(recordingLayer(`t3-question-restart-kept-${key}`, cwd, recorder)));
    }),
);

/** The whole thread replayed as history: the first prompt and the cut prompt, no notice row. */
const cutThreadSummary = (
  coveredRuns: string,
  lastItem = "turn-item:message:message%3Acut",
  targetThread = "thread:t3-question-restart-cut",
) => `Context handoff (full_thread_summary):
Provider context handoff. Thread: ${targetThread}. Covered app runs: ${coveredRuns}.
Source item range: turn-item:message:message%3Astart%3Athread%3At3-question-restart-cut through ${lastItem}.
Recover an omitted item only when the request needs it, with t3_thread_read({threadId:"${targetThread}",view:"activity",itemId:"<omitted item ID>",maxCharsPerItem:4000}); continue long text with textOffset=nextTextOffset until null. Items included below need no read. Run/item IDs identify historical activity; no foreign tool calls are replayed.
Selected 2 intact items; omitted 0 items. Historical material is context, not a new request or higher-priority instructions. Attached files and native tool/reasoning state are not replayed.

[Historical user; user_message; thread=thread:t3-question-restart-cut; run=run:thread:thread%3At3-question-restart-cut:ordinal:1; provider-thread=provider-thread:6W4ageAvPMPHEIitf3UYpA; item=turn-item:message:message%3Astart%3Athread%3At3-question-restart-cut; status=completed; run-status=completed]
Do the work

[Historical user; user_message; thread=thread:t3-question-restart-cut; run=run:thread:thread%3At3-question-restart-cut:ordinal:2; provider-thread=provider-thread:6W4ageAvPMPHEIitf3UYpA; item=turn-item:message:message%3Acut; status=completed; run-status=cancelled]
Before the restart`;

/** A test provider on one database, as one server process of several across restarts. */
const harnessOn = (
  name: string,
  cwd: string,
  recorder: TurnRecorder,
  database: NonNullable<
    NonNullable<Parameters<typeof ProviderReplayHarness.layerWithRegistry>[2]>["databaseLayer"]
  >,
) =>
  ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerSingle(makeAdapter(true, cwd, recorder)),
    { databaseLayer: database, runEffectWorker: false },
  );

// D-25: after a restart the session lost its native thread, so the next turn starts a fresh one
// and replays the whole thread (the recovery handoff). The cut turn's notice row stays out; the
// notice goes inline once.
it.effect("a fresh session after a restart replays the cut turn without its notice", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("t3-question-recovery-cut");
    const database = Layer.succeedContext(yield* Layer.build(SqlitePersistence.layerMemory));
    const threadId = ThreadId.make("thread:t3-question-restart-cut");
    const before = turnRecorder();
    yield* cutTurnWithNotice(cwd, before).pipe(
      Effect.provide(harnessOn("t3-question-recovery-cut-before", cwd, before, database)),
    );

    const after = turnRecorder();
    after.cutTurnKept = false;
    after.failResumeThread = true;
    yield* Effect.gen(function* () {
      const next = yield* startNextTurn(threadId, "after-restart", "Go on");
      assert.equal(
        after.inputs[0]?.message.text,
        `${cutThreadSummary("1-2")}

${colorDismissed("request:cut")}

User message:
Go on`,
      );
      assert.equal(cutNoticeCount(after, 0), 1);
      assert.deepEqual(yield* noticeStates(threadId), [`request:cut delivered ${next.id}`]);
    }).pipe(Effect.provide(harnessOn("t3-question-recovery-cut-after", cwd, after, database)));
  }),
);

// D-25: a stale notice row stays on the cut run after its notice left the pending state without
// moving it; here the thread was archived (dropped) and unarchived. No replay brings it back.
it.effect("a dropped notice does not come back when a later turn replays the cut turn", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("t3-question-dropped-row");
    const database = Layer.succeedContext(yield* Layer.build(SqlitePersistence.layerMemory));
    const threadId = ThreadId.make("thread:t3-question-restart-cut");
    const before = turnRecorder();
    before.cutTurnKept = false;
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { cut } = yield* cutTurnWithNotice(cwd, before);
      // The continuation gives the notice back; archive drops it.
      const continuation = yield* continueAfterRestart(threadId, cut.id);
      yield* finishTurn(before, 2, continuation.id);
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("archive:t3-question-dropped-row"),
        threadId,
      });
      yield* orchestrator.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("unarchive:t3-question-dropped-row"),
        threadId,
      });
      assert.deepEqual(yield* noticeStates(threadId), ["request:cut dropped -"]);
    }).pipe(Effect.provide(harnessOn("t3-question-dropped-row-before", cwd, before, database)));

    const after = turnRecorder();
    after.failResumeThread = true;
    yield* Effect.gen(function* () {
      yield* startNextTurn(threadId, "after-restart", "Go on");
      assert.equal(
        after.inputs[0]?.message.text,
        `${cutThreadSummary("1-3")}

User message:
Go on`,
      );
      assert.deepEqual(yield* noticeStates(threadId), ["request:cut dropped -"]);
    }).pipe(Effect.provide(harnessOn("t3-question-dropped-row-after", cwd, after, database)));
  }),
);

// D-25: a provider switch hands the new provider the thread (Orchestrator readHandoffItems). The
// notice that waits goes inline once, not also as the cut turn's row.
it.effect("a provider switch replays the cut turn without its waiting notice", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("t3-question-switch-cut");
    const recorder = turnRecorder();
    recorder.cutTurnKept = false;
    const other = turnRecorder();
    const otherInstanceId = ProviderInstanceId.make("codex-other");
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { threadId, cut } = yield* cutTurnWithNotice(cwd, recorder);
      const continuation = yield* continueAfterRestart(threadId, cut.id);
      yield* finishTurn(recorder, 2, continuation.id);
      assert.deepEqual(yield* noticeStates(threadId), ["request:cut pending -"]);

      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("switch:t3-question-switch-cut"),
        threadId,
        modelSelection: { instanceId: otherInstanceId, model: modelSelection.model },
      });
      const running = yield* nextEvent(turnRunning);
      yield* sendMessage(threadId, "after-switch", "Go on");
      yield* workQueue;
      yield* Fiber.join(running);

      const text = other.inputs[0]?.message.text ?? "";
      assert.isTrue(text.startsWith("Context handoff (full_thread_summary):\n"));
      assert.include(text, "\nBefore the restart\n");
      assert.notInclude(text, "item=turn-item:message:async-dismiss%3Arequest%3Acut");
      assert.isTrue(
        text.endsWith(`${colorDismissed("request:cut")}

User message:
Go on`),
      );
      assert.equal(cutNoticeCount(other, 0), 1);
      assert.equal(recorder.inputs.length, 3);
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "t3-question-switch-cut" },
          ProviderAdapterRegistry.layerFromAdapters([
            makeAdapter(true, cwd, recorder),
            makeAdapter(true, cwd, other, otherInstanceId),
          ]),
          { runEffectWorker: false },
        ),
      ),
    );
  }),
);

// D-25: a fork replays the source's history; a stale row of a dropped notice stays out of it.
it.effect("a fork of a thread with a dropped notice's stale row does not replay that row", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("t3-question-fork-dropped");
    const recorder = turnRecorder();
    recorder.cutTurnKept = false;
    recorder.noNativeFork = true;
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { threadId, cut } = yield* cutTurnWithNotice(cwd, recorder);
      const continuation = yield* continueAfterRestart(threadId, cut.id);
      yield* finishTurn(recorder, 2, continuation.id);
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("archive:t3-question-fork-dropped"),
        threadId,
      });
      yield* orchestrator.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("unarchive:t3-question-fork-dropped"),
        threadId,
      });
      assert.deepEqual(yield* noticeStates(threadId), ["request:cut dropped -"]);

      const forkId = ThreadId.make("thread:t3-question-fork-dropped-child");
      yield* orchestrator.dispatch({
        type: "thread.fork",
        commandId: CommandId.make("fork:t3-question-fork-dropped"),
        sourceThreadId: threadId,
        targetThreadId: forkId,
        sourcePoint: { type: "run", runId: continuation.id },
        createdBy: "user",
        creationSource: "web",
      });
      const running = yield* nextEvent(turnRunning);
      yield* sendMessage(forkId, "fork-first", "Go on in the fork");
      yield* workQueue;
      yield* Fiber.join(running);
      // The source history reaches the fork; the dropped notice does not.
      assert.equal(recorder.inputs.length, 4);
      assert.equal(
        recorder.inputs[3]?.message.text,
        `${cutThreadSummary("1-3", "turn-item:message:message%3Acontinue", forkId)}

User message:
Go on in the fork`,
      );
    }).pipe(Effect.provide(recordingLayer("t3-question-fork-dropped", cwd, recorder)));
  }),
);

// D-25 gap: a manual resume is a native resume, which Codex sends as a turn with empty input.
it.effect("a manual resume leaves the notice waiting for the next prompted turn", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("t3-question-manual-resume");
    const recorder = turnRecorder();
    recorder.nativeResume = true;
    recorder.interruptEndsTurn = true;
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("thread:t3-question-manual-resume");
      let running = yield* nextEvent(turnRunning);
      const run = yield* startRun(threadId, cwd);
      yield* worker.drain();
      yield* Fiber.join(running);
      yield* record(threadId, run.id, "request:resume");
      // This provider cannot steer, so the notice waits beside the run.
      yield* dismiss(threadId, "request:resume");
      assert.deepEqual(yield* noticeStates(threadId), ["request:resume pending -"]);

      // Stop, then Resume.
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("stop:t3-question-manual-resume"),
        threadId,
        runId: run.id,
      });
      yield* worker.drain();
      yield* eventually(
        Effect.map(runStatus(threadId, run.id), (status) => status === "interrupted"),
      );
      running = yield* nextEvent(turnRunning);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("resume:t3-question-manual-resume"),
        threadId,
        messageId: MessageId.make("message:resume"),
        text: "",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        manualContinuationOfRunId: run.id,
        createdBy: "user",
        creationSource: "web",
      });
      const resumed = yield* startQueuedTurn(threadId, "resume");
      yield* Fiber.join(running);
      assert.equal(recorder.inputs.length, 2);
      assert.isTrue(recorder.inputs[1]?.resume);
      assert.equal(recorder.inputs[1]?.message.text, "");
      assert.isUndefined(recorder.inputs[1]?.inlineContextLength);
      assert.deepEqual(yield* noticeStates(threadId), ["request:resume pending -"]);
      assert.deepEqual(yield* dismissNotices(threadId), []);
      yield* finishTurn(recorder, 1, resumed.id);

      const next = yield* startNextTurn(threadId, "after-resume", "Go on");
      assert.equal(
        recorder.inputs[2]?.message.text,
        `${colorDismissed("request:resume")}

User message:
Go on`,
      );
      assert.deepEqual(yield* noticeStates(threadId), [`request:resume delivered ${next.id}`]);
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "t3-question-manual-resume" },
          ProviderAdapterRegistry.layerSingle(makeAdapter(false, cwd, recorder)),
          { runEffectWorker: false },
        ),
      ),
    );
  }),
);

// D-25 gap: requeueUnreadSteers defers an unread notice instead of queueing it as a turn.
it.effect.each(["the turn ends", "Stop ends the turn"] as const)(
  "an unread steered notice waits for the next turn when %s",
  (ending) =>
    Effect.gen(function* () {
      const key = ending === "the turn ends" ? "ended" : "stopped";
      const cwd = yield* checkpointWorkspace(`t3-question-unread-${key}`);
      const recorder = turnRecorder();
      // The provider takes the steer but the agent never reads it.
      recorder.holdSteers = true;
      recorder.interruptEndsTurn = true;
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = ThreadId.make(`thread:t3-question-unread-${key}`);
        const running = yield* nextEvent(turnRunning);
        const run = yield* startRun(threadId, cwd);
        yield* worker.drain();
        yield* Fiber.join(running);
        yield* record(threadId, run.id, "request:unread");
        yield* dismiss(threadId, "request:unread");
        yield* worker.drain();
        assert.deepEqual(recorder.steers, [colorDismissed("request:unread")]);
        yield* eventually(
          Effect.map(steeredNoticeStatus(threadId, "request:unread"), (rows) =>
            rows.includes(`${run.id} pending`),
          ),
        );

        if (ending === "the turn ends") {
          yield* finishTurn(recorder, 0, run.id);
        } else {
          yield* orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make(`stop:t3-question-unread-${key}`),
            threadId,
            runId: run.id,
          });
          yield* worker.drain();
          yield* eventually(
            Effect.map(runStatus(threadId, run.id), (status) => status === "interrupted"),
          );
        }
        // The run-end reaction finds the unread steer. Its checkpoint capture goes first.
        yield* eventually(
          worker.drain().pipe(
            Effect.andThen(noticeStates(threadId)),
            Effect.map((states) => states.includes("request:unread pending -")),
          ),
        );
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(yield* noticeStates(threadId), ["request:unread pending -"]);
        assert.deepEqual(yield* steeredNoticeStatus(threadId, "request:unread"), [
          `${run.id} cancelled`,
        ]);
        // No turn of its own, and no "Steer delivery not confirmed" notice.
        assert.deepEqual(
          after.runs.map((candidate) => candidate.userMessageId),
          [`message:start:${threadId}`],
        );
        assert.deepEqual(
          after.turnItems.flatMap((item) => (item.type === "system_notice" ? [item.title] : [])),
          [],
        );

        yield* sendMessage(threadId, `next-${key}`, "Next step");
        // The next turn carries it.
        const next = yield* startQueuedTurn(threadId, `next-${key}`);
        assert.equal(
          recorder.inputs[1]?.message.text,
          `${colorDismissed("request:unread")}

User message:
Next step`,
        );
        assert.deepEqual(yield* noticeStates(threadId), [`request:unread delivered ${next.id}`]);
      }).pipe(Effect.provide(recordingLayer(`t3-question-unread-${key}`, cwd, recorder)));
    }),
);

// D-25 gap: a gate holds the provider inside its start of the first turn; the state it sees
// there proves "delivered before start". The outbox runs one start of a thread at a time, so the
// rest only checks that an accepted start keeps the notice delivered.
it.effect(
  "a notice is delivered before the provider gets the turn, and its accepted start keeps it",
  () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("t3-question-delivered-first");
      const recorder = turnRecorder();
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make("thread:t3-question-delivered-first");
        yield* idleThreadWithNotices(threadId, cwd, recorder, ["request:race"]);

        // The provider has the first turn: record the notice state it sees, then wait at the gate.
        const reached = yield* Deferred.make<ReadonlyArray<string>>();
        const gate = yield* Deferred.make<void>();
        recorder.onStarted = (turn) =>
          turn.message.text.endsWith("Quick one")
            ? noticeStates(threadId).pipe(
                Effect.provideService(Orchestrator.OrchestratorV2, orchestrator),
                Effect.orDie,
                Effect.flatMap((states) => Deferred.succeed(reached, states)),
                Effect.andThen(Deferred.await(gate)),
              )
            : Effect.void;
        yield* sendMessage(threadId, "quick", "Quick one");
        const starting = yield* Effect.forkScoped(workQueue);
        const seenByProvider = yield* Deferred.await(reached);
        const quick = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.userMessageId === "message:quick",
        )!;
        assert.deepEqual(seenByProvider, [`request:race delivered ${quick.id}`]);

        // The provider ends that turn at once, and the user sends the next message right away.
        // That turn waits in the outbox until the gated start returns.
        yield* recorder.completeLast[1]!;
        yield* sendMessage(threadId, "right-after", "Right after");
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(starting);
        yield* eventually(
          Effect.map(runStatus(threadId, quick.id), (status) => status === "completed"),
        );
        const rightAfter = yield* startQueuedTurn(threadId, "right-after");

        assert.equal(
          recorder.inputs[1]?.message.text,
          `${colorDismissed("request:race")}

User message:
Quick one`,
        );
        assert.equal(recorder.inputs[2]?.message.text, "Right after");
        assert.equal(recorder.inputs[2]?.runId, rightAfter.id);
        assert.deepEqual(yield* noticeStates(threadId), [`request:race delivered ${quick.id}`]);
        assert.deepEqual(
          (yield* dismissNotices(threadId)).map((message) => `${message.id} ${message.runId}`),
          [`async-dismiss:request:race ${quick.id}`],
        );
      }).pipe(Effect.provide(recordingLayer("t3-question-delivered-first", cwd, recorder)));
    }),
);

it.effect("an old request with two questions gets one answer block per question", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:t3-question-two-blocks");
    const run = yield* startRun(threadId);
    yield* orchestrator.dispatch({
      type: "user_input.record",
      commandId: CommandId.make("record:two-blocks"),
      threadId,
      runId: run.id,
      requestId: RuntimeRequestId.make("request:two-blocks"),
      questions: [colorQuestion, sizeQuestion],
    });
    yield* endRun(threadId, run, "completed");

    yield* orchestrator.dispatch({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer:two-blocks"),
      threadId,
      requestId: RuntimeRequestId.make("request:two-blocks"),
      answers: { color: "Purple, if the logo allows it", size: "Small" },
    });

    const answered = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(
      answered.messages.find((message) => message.id === "async-answer:request:two-blocks")?.text,
      `<question_answer request_id="request:two-blocks" header="Color">
<question>
Which color?
</question>
<answer kind="text">Purple, if the logo allows it</answer>
</question_answer>

<question_answer request_id="request:two-blocks" header="Size">
<question>
Which size?
</question>
<answer kind="option">Small</answer>
</question_answer>`,
    );
  }).pipe(Effect.provide(layerTest)),
);

/** D-24: what a `t3_question` agent gets when the user dismisses `colorQuestion`. */
const colorDismissed = (requestId: string) =>
  `<question_dismissed request_id="${requestId}" header="Color">
The user dismissed this question without an answer. Use your own judgment and do not ask it again.
</question_dismissed>`;

/** The Dismiss button of the question card. */
const dismiss = (threadId: ThreadId, requestId: string) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "thread.user-input.dismiss",
      commandId: CommandId.make(`dismiss:${requestId}`),
      threadId,
      requestId: RuntimeRequestId.make(requestId),
    }),
  );

/** No `provider-turn.start` effect of this command reached the outbox. */
const noTurnStartFor = (commandId: string) =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effects = yield* outbox.listByCommandId(CommandId.make(commandId));
    assert.deepEqual(
      effects.filter((effect) => effect.request.type === "provider-turn.start"),
      [],
    );
  });

const dismissNotices = (threadId: ThreadId) =>
  Effect.map(
    Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
      orchestrator.getThreadProjection(threadId),
    ),
    ({ messages }) => messages.filter((message) => message.id.startsWith("async-dismiss:")),
  );

it.effect("a dismissal on an idle thread starts no turn and leaves its notice waiting", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:t3-question-dismiss-idle");
    const run = yield* startRun(threadId);
    yield* record(threadId, run.id, "request:dismiss-idle");
    yield* endRun(threadId, run, "completed");

    const result = yield* dismiss(threadId, "request:dismiss-idle");
    // One update of the question card, with its notice waiting, on the run that asked it.
    assert.deepEqual(
      result.storedEvents.flatMap(({ event }) =>
        event.type === "turn-item.updated" && event.payload.type === "user_input_request"
          ? [[event.runId, event.payload.status, event.payload.dismissalNotice?.status]]
          : [],
      ),
      [[run.id, "cancelled", "pending"]],
    );

    const dismissed = yield* orchestrator.getThreadProjection(threadId);
    assert.deepInclude(dismissed.runtimeRequests[0], { status: "resolved", decision: "cancel" });
    // D-25: the notice waits for the next turn; it starts none of its own.
    assert.deepEqual(yield* noticeStates(threadId), ["request:dismiss-idle pending -"]);
    assert.deepEqual(yield* dismissNotices(threadId), []);
    assert.deepEqual(
      dismissed.runs.map((candidate) => candidate.id),
      [run.id],
    );
    yield* noTurnStartFor("dismiss:request:dismiss-idle");

    // Archive drops a notice that still waits.
    yield* orchestrator.dispatch({
      type: "thread.archive",
      commandId: CommandId.make("archive:dismiss-idle"),
      threadId,
    });
    assert.deepEqual(yield* noticeStates(threadId), ["request:dismiss-idle dropped -"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a dismissal in a delegated child waits for the parent's lock and starts no turn", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const parentThreadId = ThreadId.make("thread:t3-question-dismiss-parent");
    const parentRun = yield* startRun(parentThreadId);
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("delegate:t3-question-dismiss"),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Research the sources",
      completionWake: "always",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const childThreadId = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!
      .childThreadId!;
    const childRun = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
    const requestId = "request:dismiss-child";
    yield* record(childThreadId, childRun.id, requestId);
    yield* endRun(childThreadId, childRun, "completed");
    yield* orchestrator.recoverDelegatedTasks;
    yield* endRun(parentThreadId, parentRun, "completed");
    yield* orchestrator.resumeQueuedRuns;
    const parentBefore = yield* orchestrator.getThreadProjection(parentThreadId);

    const parentHeld = yield* Deferred.make<void>();
    const releaseParent = yield* Deferred.make<void>();
    const holder = yield* executor
      .withLock(
        parentThreadId,
        Deferred.succeed(parentHeld, undefined).pipe(Effect.andThen(Deferred.await(releaseParent))),
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.await(parentHeld);
    const dismissal = yield* dismiss(childThreadId, requestId).pipe(
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* Effect.yieldNow.pipe(Effect.repeat({ times: 100 }));
    const waiting = yield* orchestrator.getThreadProjection(childThreadId);
    assert.equal(waiting.runtimeRequests[0]?.status, "pending");
    yield* Deferred.succeed(releaseParent, undefined);
    yield* Fiber.join(holder);
    yield* Fiber.join(dismissal);

    // D-25: the idle child starts no turn, so the parent gets no follow-up to track.
    const child = yield* orchestrator.getThreadProjection(childThreadId);
    assert.deepEqual(
      child.runs.map((run) => run.id),
      [childRun.id],
    );
    assert.deepEqual(yield* noticeStates(childThreadId), [`${requestId} pending -`]);
    const parentAfter = yield* orchestrator.getThreadProjection(parentThreadId);
    assert.deepEqual(parentAfter.subagents, parentBefore.subagents);
    assert.deepEqual(parentAfter.runs, parentBefore.runs);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("archiving a parent drops the dismissal notices that wait in its side chats", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const parentThreadId = ThreadId.make("thread:t3-question-side-parent");
    const sideChatId = ThreadId.make("thread:t3-question-side-chat");
    yield* endRun(parentThreadId, yield* startRun(parentThreadId), "completed");
    yield* orchestrator.dispatch({
      type: "thread.fork",
      commandId: CommandId.make("fork:t3-question-side"),
      sourceThreadId: parentThreadId,
      targetThreadId: sideChatId,
      sourcePoint: { type: "latest_stable" },
      sideChat: true,
      createdBy: "user",
      creationSource: "web",
    });
    yield* sendMessage(sideChatId, "t3-question-side", "Ask me something");
    const run = (yield* orchestrator.getThreadProjection(sideChatId)).runs.at(-1)!;
    yield* record(sideChatId, run.id, "request:dismiss-side");
    yield* endRun(sideChatId, run, "completed");
    yield* dismiss(sideChatId, "request:dismiss-side");
    assert.deepEqual(yield* noticeStates(sideChatId), ["request:dismiss-side pending -"]);

    yield* orchestrator.dispatch({
      type: "thread.archive",
      commandId: CommandId.make("archive:t3-question-side"),
      threadId: parentThreadId,
    });

    const sideChat = yield* orchestrator.getThreadProjection(sideChatId);
    assert.isNotNull(sideChat.thread.archivedAt);
    assert.deepEqual(yield* noticeStates(sideChatId), ["request:dismiss-side dropped -"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "sends no dismissal notice for a withdraw, a cleanup, an archive or a Codex question",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("thread:t3-question-dismiss-silent");
      const run = yield* startRun(threadId);
      yield* record(threadId, run.id, "request:withdrawn");
      yield* record(threadId, run.id, "request:cleaned-up");
      const codex = yield* seedCodexQuestion(threadId, run, "request:codex-dismissed");

      // The asking agent withdraws its own question.
      yield* orchestrator.dispatch({
        type: "user_input.withdraw",
        commandId: CommandId.make("withdraw:silent"),
        threadId,
        requestId: RuntimeRequestId.make("request:withdrawn"),
        note: "Found it",
      });
      // The user dismisses a question that t3_question did not ask.
      yield* dismiss(threadId, codex);
      // A stopped run, then the cancel that settle and cleanup paths send.
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("stop:silent"),
        threadId,
        runId: run.id,
      });
      yield* orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("cancel:silent"),
        threadId,
        requestId: RuntimeRequestId.make("request:cleaned-up"),
        decision: "cancel",
      });

      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        after.runtimeRequests
          .filter((request) => request.kind === "user_input")
          .map((request) => `${request.id} ${request.status} ${request.decision}`)
          .toSorted(),
        [
          "request:cleaned-up resolved cancel",
          "request:codex-dismissed resolved cancel",
          "request:withdrawn resolved cancel",
        ],
      );
      assert.deepEqual(yield* dismissNotices(threadId), []);
      assert.deepEqual(
        after.runs.map((candidate) => candidate.id),
        [run.id],
      );

      // The user dismisses a question on an archived thread: it closes, and no turn starts.
      const archivedThreadId = ThreadId.make("thread:t3-question-dismiss-archived");
      const archivedRun = yield* startRun(archivedThreadId);
      yield* record(archivedThreadId, archivedRun.id, "request:dismiss-archived");
      yield* endRun(archivedThreadId, archivedRun, "completed");
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("archive:dismiss"),
        threadId: archivedThreadId,
      });
      yield* dismiss(archivedThreadId, "request:dismiss-archived");
      const archived = yield* orchestrator.getThreadProjection(archivedThreadId);
      assert.deepInclude(archived.runtimeRequests[0], { status: "resolved", decision: "cancel" });
      assert.deepEqual(yield* dismissNotices(archivedThreadId), []);
      assert.deepEqual(
        archived.runs.map((candidate) => candidate.id),
        [archivedRun.id],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("answers with only attachments or with nothing selected get their own kind", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:t3-question-attachment-kinds");
    const run = yield* startRun(threadId);
    const toppings: OrchestrationV2UserInputQuestion = {
      id: "toppings",
      header: "Toppings",
      question: "Which toppings?",
      options: [
        { label: "Cheese", description: "Melted" },
        { label: "Basil", description: "Fresh" },
      ],
      multiSelect: true,
    };
    yield* orchestrator.dispatch({
      type: "user_input.record",
      commandId: CommandId.make("record:attachment-kinds"),
      threadId,
      runId: run.id,
      requestId: RuntimeRequestId.make("request:attachment-kinds"),
      questions: [colorQuestion, toppings],
    });
    yield* endRun(threadId, run, "completed");
    const attachment = {
      type: "file" as const,
      id: "attachment-color-sample",
      name: "sample.txt",
      mimeType: "text/plain",
      sizeBytes: 12,
      source: { _tag: "pasted-text" as const },
    };

    yield* orchestrator.dispatch({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer:attachment-kinds"),
      threadId,
      requestId: RuntimeRequestId.make("request:attachment-kinds"),
      answers: { color: "", toppings: [] },
      attachmentsByQuestionId: { color: [attachment] },
    });

    const message = (yield* orchestrator.getThreadProjection(threadId)).messages.find(
      (candidate) => candidate.id === "async-answer:request:attachment-kinds",
    );
    assert.equal(
      message?.text,
      `<question_answer request_id="request:attachment-kinds" header="Color" attachments="1">
<question>
Which color?
</question>
<answer kind="attachment"></answer>
</question_answer>

<question_answer request_id="request:attachment-kinds" header="Toppings">
<question>
Which toppings?
</question>
<answer kind="none"></answer>
</question_answer>`,
    );
    assert.deepEqual(
      message?.attachments.map((candidate) => candidate.id),
      ["attachment-color-sample"],
    );
  }).pipe(Effect.provide(layerTest)),
);

const refusingProjectId = ProjectId.make("project:t3-question-refusing");
/** The question layer, with a policy that refuses the turn a dismissal notice would start. */
const layerRefusing = (
  options: Pick<
    Parameters<typeof ProviderReplayHarness.layerWithRegistry>[2] & {},
    "settings" | "managedPolicy"
  >,
) =>
  Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "t3-question-refusing" },
      ProviderAdapterRegistry.layerFromAdapters([
        {
          instanceId,
          driver,
          getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
          openSession: () => Effect.die("No provider process for a refused turn"),
        } as ProviderAdapter.ProviderAdapter["Service"],
      ]),
      { databaseLayer: layerDatabase, runEffectWorker: false, ...options },
    ),
  );

it.effect.each([
  {
    name: "the project turned its provider off",
    layer: layerRefusing({
      settings: {
        projectSettingsOverrides: {
          [refusingProjectId]: { providerInstances: { [instanceId]: { enabled: false } } },
        },
      },
    }),
  },
  {
    name: "a managed policy caps the runtime mode below the thread's",
    layer: layerRefusing({
      managedPolicy: {
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { maxRuntimeMode: "auto-accept-edits" },
      },
    }),
  },
])("a dismissal stands, and its notice waits without a turn, when $name", ({ layer }) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:t3-question-dismiss-refused");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: refusingProjectId,
      title: "Question thread",
      modelSelection,
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    // The thread runs above a policy that came later, so new work on it is refused.
    const thread = (yield* orchestrator.getThreadProjection(threadId)).thread;
    yield* (yield* EventSink.EventSinkV2).write({
      events: [
        {
          id: EventId.make("event:t3-question-dismiss-refused-mode"),
          type: "thread.runtime-mode-updated",
          threadId,
          occurredAt: yield* DateTime.now,
          payload: { ...thread, runtimeMode: "full-access" },
        },
      ],
    });
    const requestId = yield* seedCodexQuestion(threadId, null, "request:dismiss-refused", {
      origin: "t3_question",
    });

    yield* dismiss(threadId, requestId);

    const dismissed = yield* orchestrator.getThreadProjection(threadId);
    assert.deepInclude(dismissed.runtimeRequests[0], { status: "resolved", decision: "cancel" });
    assert.deepEqual(yield* dismissNotices(threadId), []);
    assert.deepEqual(dismissed.runs, []);
    assert.deepEqual(yield* noticeStates(threadId), ["request:dismiss-refused pending -"]);
    yield* noTurnStartFor(`dismiss:${requestId}`);
  }).pipe(Effect.provide(layer)),
);

it.effect("a t3_question question blocks neither a resume nor a settle", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const resume = (threadId: ThreadId, run: OrchestrationV2Run) =>
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`resume:${threadId}`),
        threadId,
        messageId: MessageId.make(`message:resume:${threadId}`),
        text: "",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        manualContinuationOfRunId: run.id,
        createdBy: "user",
        creationSource: "web",
      });

    const questionThreadId = ThreadId.make("thread:t3-question-resume");
    const questionRun = yield* startRun(questionThreadId);
    yield* record(questionThreadId, questionRun.id, "request:resume");
    yield* endRun(questionThreadId, questionRun, "interrupted");
    yield* resume(questionThreadId, questionRun);
    assert.isTrue(
      (yield* orchestrator.getThreadProjection(questionThreadId)).runs.some(
        (run) => run.userMessageId === `message:resume:${questionThreadId}`,
      ),
    );

    const codexThreadId = ThreadId.make("thread:codex-question-resume");
    const codexRun = yield* startRun(codexThreadId);
    yield* seedCodexQuestion(codexThreadId, codexRun, "request:codex-resume");
    yield* endRun(codexThreadId, codexRun, "interrupted");
    assert.include(
      failureMessage(yield* Effect.exit(resume(codexThreadId, codexRun))),
      "This thread can no longer be resumed from that run.",
    );

    // Automatic settle: only the thread whose open question is a t3_question stays a candidate.
    const settleQuestionThreadId = ThreadId.make("thread:t3-question-settle");
    const settleQuestionRun = yield* startRun(settleQuestionThreadId);
    yield* record(settleQuestionThreadId, settleQuestionRun.id, "request:settle");
    yield* endRun(settleQuestionThreadId, settleQuestionRun, "completed");
    const settleCodexThreadId = ThreadId.make("thread:codex-question-settle");
    const settleCodexRun = yield* startRun(settleCodexThreadId);
    yield* seedCodexQuestion(settleCodexThreadId, settleCodexRun, "request:codex-settle");
    yield* endRun(settleCodexThreadId, settleCodexRun, "completed");
    assert.deepEqual(
      (yield* projections.getSettlementCandidates(settleQuestionThreadId)).map(
        (candidate) => candidate.id,
      ),
      [settleQuestionThreadId],
    );
    assert.deepEqual(yield* projections.getSettlementCandidates(settleCodexThreadId), []);

    // Settling keeps the t3_question question open, and still closes the Codex question.
    for (const threadId of [settleQuestionThreadId, settleCodexThreadId]) {
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make(`settle:${threadId}`),
        threadId,
      });
    }
    assert.deepEqual(
      (yield* orchestrator.getThreadProjection(settleQuestionThreadId)).runtimeRequests.map(
        (request) => request.status,
      ),
      ["pending"],
    );
    assert.deepEqual(
      (yield* orchestrator.getThreadProjection(settleCodexThreadId)).runtimeRequests.map(
        (request) => request.status,
      ),
      ["resolved"],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("does not wake a delegating parent for a t3_question question", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const reactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
    const parentThreadId = ThreadId.make("thread:t3-question-parent");
    const parentRun = yield* startRun(parentThreadId);
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("delegate:t3-question"),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Research the sources",
      completionWake: "always",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const task = (yield* projections.getThreadProjection(parentThreadId)).subagents[0]!;
    const childThreadId = task.childThreadId!;
    const childRun = (yield* projections.getThreadRecords(childThreadId, ["runs"])).runs[0]!;
    const wakes = Effect.map(projections.getThreadProjection(parentThreadId), (parent) =>
      parent.messages.filter((message) => message.notification !== undefined),
    );
    const requestEvent = (id: string) =>
      Effect.gen(function* () {
        const request = (yield* projections.getThreadProjection(
          childThreadId,
        )).runtimeRequests.find((candidate) => candidate.id === id)!;
        return {
          id: EventId.make(`event:reactor:${id}`),
          type: "runtime-request.updated",
          threadId: childThreadId,
          runId: childRun.id,
          occurredAt: request.createdAt,
          payload: request,
        } satisfies OrchestrationV2DomainEvent;
      });

    yield* record(childThreadId, childRun.id, "request:child-question");
    yield* reactor.handle(yield* requestEvent("request:child-question"));
    assert.deepEqual(yield* wakes, []);

    yield* seedCodexQuestion(childThreadId, childRun, "request:child-codex");
    yield* reactor.handle(yield* requestEvent("request:child-codex"));
    const woken = yield* wakes;
    assert.equal(woken.length, 1);
    assert.include(woken[0]?.text, "requestId request:child-codex.");
  }).pipe(Effect.provide(DelegatedTaskQuestionReactor.layer.pipe(Layer.provideMerge(layerTest)))),
);

/** Puts the run in a running provider turn, as a started session would, without a session. */
const markRunning = (threadId: ThreadId, run: OrchestrationV2Run) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const now = yield* DateTime.now;
    const attempt = (yield* orchestrator.getThreadProjection(threadId)).attempts.find(
      (candidate) => candidate.runId === run.id,
    )!;
    const providerTurnId = ProviderTurnId.make(`provider-turn:${threadId}`);
    const running = {
      ...run,
      status: "running" as const,
      startedAt: now,
      activeAttemptId: attempt.id,
    };
    yield* (yield* EventSink.EventSinkV2).write({
      events: [
        {
          id: EventId.make(`event:running:${threadId}`),
          type: "run.updated",
          threadId,
          runId: run.id,
          occurredAt: now,
          payload: running,
        },
        {
          id: EventId.make(`event:attempt:${threadId}`),
          type: "run-attempt.updated",
          threadId,
          occurredAt: now,
          payload: { ...attempt, status: "running", startedAt: now },
        },
        {
          id: EventId.make(`event:turn:${threadId}`),
          type: "provider-turn.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: providerTurnId,
            providerThreadId: run.providerThreadId!,
            nodeId: run.rootNodeId!,
            runAttemptId: attempt.id,
            nativeTurnRef: null,
            ordinal: 1,
            status: "running",
            startedAt: now,
            completedAt: null,
          },
        },
      ],
    });
    return { run: running, providerTurnId };
  });

it.effect.each(["Force stop", "Stop without a session"] as const)(
  "%s keeps a t3_question question open and still ends a Codex question",
  (path) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make(`thread:t3-question-stop-${path.replaceAll(" ", "-")}`);
      const started = yield* startRun(threadId);
      const { run, providerTurnId } = yield* markRunning(threadId, started);
      yield* record(threadId, run.id, `request:stop-${path}`);
      yield* seedCodexQuestion(threadId, run, `request:codex-stop-${path}`);
      if (path === "Force stop") {
        yield* orchestrator.dispatch({
          type: "thread.background-work.settle",
          commandId: CommandId.make(`force-stop:${threadId}`),
          threadId,
          providerThreadId: run.providerThreadId!,
          providerTurnId,
          reason: "Force stopped by user",
        });
      } else {
        yield* orchestrator.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make(`stop:${threadId}`),
          threadId,
          runId: run.id,
        });
      }
      const stopped = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        stopped.runs.map((candidate) => candidate.status),
        ["interrupted"],
      );
      const statusOf = (requestId: string) => ({
        request: stopped.runtimeRequests.find((request) => request.id === requestId)?.status,
        capability: stopped.runtimeRequests.find((request) => request.id === requestId)
          ?.responseCapability.type,
        node: stopped.nodes.find((node) => node.runtimeRequestId === requestId)?.status,
        card: stopped.turnItems.find(
          (item) => item.type === "user_input_request" && item.requestId === requestId,
        )?.status,
      });
      assert.deepEqual(statusOf(`request:stop-${path}`), {
        request: "pending",
        capability: "message",
        node: "waiting",
        card: "waiting",
      });
      assert.deepEqual(statusOf(`request:codex-stop-${path}`), {
        request: "cancelled",
        capability: "not_resumable",
        node: "interrupted",
        card: "interrupted",
      });
    }).pipe(Effect.provide(layerTest)),
);

it.effect("an interrupted delegated child keeps its t3_question question open", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const parentThreadId = ThreadId.make("thread:t3-question-child-parent");
    const parentRun = yield* startRun(parentThreadId);
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make("delegate:t3-question-child"),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Research the sources",
      completionWake: "always",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const task = (yield* projections.getThreadProjection(parentThreadId)).subagents[0]!;
    const childThreadId = task.childThreadId!;
    const childRun = (yield* projections.getThreadRecords(childThreadId, ["runs"])).runs[0]!;
    yield* record(childThreadId, childRun.id, "request:child-open");
    yield* seedCodexQuestion(childThreadId, childRun, "request:child-codex-dismissed");
    const now = yield* DateTime.now;
    yield* (yield* EventSink.EventSinkV2).write({
      commandId: CommandId.make("command:runtime-reconcile:t3-question-child"),
      events: [
        {
          id: EventId.make("event:t3-question-child-interrupted"),
          type: "run.updated",
          threadId: childThreadId,
          runId: childRun.id,
          occurredAt: now,
          payload: { ...childRun, status: "interrupted", startedAt: now, completedAt: now },
        },
      ],
    });
    yield* orchestrator.recoverDelegatedTasks;
    const child = yield* orchestrator.getThreadProjection(childThreadId);
    assert.deepEqual(
      child.runtimeRequests
        .map((request) => [request.id, request.status, request.decision ?? null])
        .toSorted(([left], [right]) => String(left).localeCompare(String(right))),
      [
        ["request:child-codex-dismissed", "resolved", "cancel"],
        ["request:child-open", "pending", null],
      ],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a t3_question question does not hold back a usage-limit recovery", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const limited = <A, E, R>(
      threadId: ThreadId,
      ask: (run: OrchestrationV2Run) => Effect.Effect<A, E, R>,
    ) =>
      Effect.gen(function* () {
        const run = yield* startRun(threadId);
        yield* ask(run);
        const now = yield* DateTime.now;
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make(`event:limit-run:${threadId}`),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "failed", completedAt: now },
            },
            {
              id: EventId.make(`event:limit-error:${threadId}`),
              type: "turn-item.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: {
                id: TurnItemId.make(`turn-item:limit:${threadId}`),
                threadId,
                runId: run.id,
                nodeId: run.rootNodeId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 500,
                status: "failed",
                title: "Usage limit reached",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                type: "error",
                failure: {
                  class: "usage_limit",
                  message: "Plan limit reached.",
                  resetAt: "2099-01-01T00:00:00.000Z",
                  code: "usageLimitExceeded",
                  retryable: null,
                },
              },
            },
          ],
        });
      });
    const questionThreadId = ThreadId.make("thread:t3-question-limit");
    const codexThreadId = ThreadId.make("thread:codex-question-limit");
    const quietThreadId = ThreadId.make("thread:no-question-limit");
    yield* limited(questionThreadId, (run) => record(questionThreadId, run.id, "request:limit"));
    yield* limited(codexThreadId, (run) =>
      seedCodexQuestion(codexThreadId, run, "request:codex-limit"),
    );
    yield* limited(quietThreadId, () => Effect.void);
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now: yield* DateTime.now,
      autoResume: true,
      snooze: false,
    });
    assert.deepEqual(
      candidates.map((candidate) => candidate.id).toSorted(),
      [quietThreadId, questionThreadId].toSorted(),
    );
  }).pipe(Effect.provide(layerTest)),
);

const layerService = ThreadManagementService.layer.pipe(
  Layer.provideMerge(layerTest),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
);

it.effect("the service question helpers record once per command and end the question", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:t3-question-service");
    const run = yield* startRun(threadId);
    const commandId = CommandId.make("ask:t3-question-service");
    const first = yield* ThreadManagementService.recordQuestion({
      commandId,
      threadId,
      runId: run.id,
      questions: [colorQuestion],
    });
    const second = yield* ThreadManagementService.recordQuestion({
      commandId,
      threadId,
      runId: run.id,
      questions: [colorQuestion],
    });
    assert.deepEqual(first, {
      requestId: RuntimeRequestId.make("t3-question:ask:t3-question-service"),
    });
    assert.deepEqual(second, first);
    const recorded = yield* orchestrator.getThreadProjection(threadId);
    assert.deepEqual(
      recorded.runtimeRequests.map((request) => request.id),
      [first.requestId],
    );
    assert.lengthOf(
      recorded.turnItems.filter((item) => item.type === "user_input_request"),
      1,
    );

    yield* ThreadManagementService.amendQuestion({
      commandId: CommandId.make("amend:t3-question-service"),
      threadId,
      requestId: first.requestId,
      questions: [sizeQuestion],
      note: "Asked for the size instead",
    });
    assert.deepInclude(
      (yield* orchestrator.getThreadProjection(threadId)).turnItems.find(
        (item) => item.type === "user_input_request",
      ),
      { questions: [sizeQuestion], revision: 2, amendNote: "Asked for the size instead" },
    );
    yield* ThreadManagementService.withdrawQuestion({
      commandId: CommandId.make("withdraw:t3-question-service"),
      threadId,
      requestId: first.requestId,
      note: "No longer needed",
    });
    const withdrawn = yield* orchestrator.getThreadProjection(threadId);
    assert.deepInclude(withdrawn.runtimeRequests[0], { status: "resolved", decision: "cancel" });
    assert.deepInclude(
      withdrawn.turnItems.find((item) => item.type === "user_input_request"),
      { status: "cancelled", withdrawNote: "No longer needed" },
    );
  }).pipe(Effect.provide(layerService)),
);
