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
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as DelegatedTaskQuestionReactor from "./DelegatedTaskQuestionReactor.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };

/** What a test adapter saw: each turn's input, and a way to end the last turn. */
type TurnRecorder = {
  readonly inputs: Array<ProviderAdapter.ProviderAdapterV2TurnInput>;
  readonly completeLast: Array<Effect.Effect<void>>;
  /** Ends the turn at the same index as a provider that dropped its prompt. */
  readonly dropLast: Array<Effect.Effect<void>>;
  /** The steers the provider took. */
  readonly steers: Array<string>;
  /** Set to make the provider decline each steer. */
  declineSteers?: boolean;
  /** How many of the next turn starts fail, as a transport or API error would. */
  failStarts?: number;
};
const turnRecorder = (): TurnRecorder => ({
  inputs: [],
  completeLast: [],
  dropLast: [],
  steers: [],
});

/** A provider whose sessions start turns that keep running until the test ends them. */
const makeAdapter = (supportsActiveSteering: boolean, cwd: string, recorder?: TurnRecorder) => {
  const capabilities = {
    ...CodexProviderCapabilitiesV2,
    turns: { ...CodexProviderCapabilitiesV2.turns, supportsActiveSteering },
  };
  const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        const now = yield* DateTime.now;
        return {
          instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd,
            model: modelSelection.model,
            capabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${threadId}`),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (turn) => {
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
            recorder?.inputs.push(turn);
            recorder?.dropLast.push(
              Queue.offerAll(events, [
                {
                  type: "provider_turn.updated",
                  driver,
                  providerTurn: { ...providerTurn, status: "completed", completedAt: now },
                },
                {
                  type: "turn.terminal",
                  driver,
                  providerThreadId: turn.providerThread.id,
                  providerTurnId: providerTurn.id,
                  runOrdinal: turn.runOrdinal,
                  status: "completed",
                  failure: null,
                  threadDisposition: "reusable",
                  promptDropped: true,
                },
              ]).pipe(Effect.asVoid),
            );
            recorder?.completeLast.push(
              Queue.offerAll(events, [
                {
                  type: "provider_turn.updated",
                  driver,
                  providerTurn: { ...providerTurn, status: "completed", completedAt: now },
                },
                {
                  type: "turn.terminal",
                  driver,
                  providerThreadId: turn.providerThread.id,
                  providerTurnId: providerTurn.id,
                  runOrdinal: turn.runOrdinal,
                  status: "completed",
                  failure: null,
                  threadDisposition: "reusable",
                },
              ]).pipe(Effect.asVoid),
            );
            return Queue.offer(events, {
              type: "provider_turn.updated",
              driver,
              providerTurn,
            }).pipe(Effect.asVoid);
          },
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
                }),
          interruptTurn: () => Effect.void,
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
        getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
        openSession: () => Effect.die("No provider process needed for question commands"),
      } as ProviderAdapter.ProviderAdapterV2["Service"],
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
          getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
          planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
          openSession: () => Effect.die("No provider process for a refused turn"),
        } as ProviderAdapter.ProviderAdapterV2["Service"],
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
