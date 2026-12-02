// `t3_question` through its real access declaration, the real ThreadManagementService and the
// real orchestrator over an in-memory database. The provider never runs, so a started run
// stays active.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { CodexProviderCapabilitiesV2 } from "../../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../../../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as ThreadHandlers from "./handlers.ts";
import { ThreadToolkit } from "./tools.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");

const layerDatabase = SqlitePersistence.layerMemory;
const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
  {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("No provider process needed for question commands"),
  } as ProviderAdapter.ProviderAdapterV2["Service"],
]);
const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
  { name: "mcp-t3-question" },
  layerRegistry,
  { databaseLayer: layerDatabase, runEffectWorker: false },
);
const layerSettings = ServerSettings.layerTest({
  providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
});
const layerTest = ThreadManagementService.layer.pipe(
  Layer.provideMerge(layerOrchestrator),
  Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
  Layer.provideMerge(layerSettings),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const scopeOf = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment:t3-question"),
  requestNamespace: `provider-session:${threadId}`,
  thread: {
    threadId,
    providerSessionId: `provider-session:${threadId}`,
    providerInstanceId: instanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});

const color = {
  header: "Color",
  question: "Which color?",
  options: [
    { label: "Red", description: "Warm" },
    { label: "Blue", description: "Cool" },
  ],
};
const size = {
  header: "Size",
  question: "Which size?",
  options: [
    { label: "Small", description: "Fits in a pocket" },
    { label: "Large", description: "Fills a shelf" },
  ],
  multiSelect: true,
};

/** Calls `t3_question` as the agent of `threadId`. A failure comes back as the result. */
const call = (threadId: ThreadId, params: Record<string, unknown>) =>
  callIn(scopeOf(threadId), params);

/** Calls `t3_question` with the MCP scope `scope`. */
const callIn = (scope: McpInvocationContext.McpInvocationScope, params: Record<string, unknown>) =>
  Effect.gen(function* () {
    const toolkit = yield* ThreadToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(ThreadHandlers.layer)),
    );
    const results = yield* toolkit
      .handle("t3_question", params as never)
      .pipe(Stream.unwrap, Stream.runCollect);
    const last = results.at(-1)!;
    return {
      isFailure: last.isFailure,
      failureOrigin: last.isFailure ? last.failureOrigin : undefined,
      result: last.result as any,
    };
  }).pipe(Effect.provideService(McpInvocationContext.McpInvocationContext, scope));

const createThread = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:t3-question"),
      title: "Question thread",
      modelSelection: { instanceId, model: "gpt-5.1-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
  });

const startRun = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* createThread(threadId);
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

const projection = (threadId: ThreadId) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.getThreadProjection(threadId),
  );

const questionItem = (threadId: ThreadId, requestId: string) =>
  Effect.map(projection(threadId), ({ turnItems }) => {
    const item = turnItems.find(
      (candidate) => candidate.type === "user_input_request" && candidate.requestId === requestId,
    );
    assert.isTrue(item?.type === "user_input_request");
    return item as Extract<typeof item, { readonly type: "user_input_request" }>;
  });

/** A message-mode question as Codex records it: no `t3_question` origin. */
const seedCodexQuestion = (threadId: ThreadId, id: string) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const nodeId = NodeId.make(`node:${id}`);
    const requestId = RuntimeRequestId.make(id);
    yield* (yield* EventSink.EventSinkV2).write({
      events: [
        {
          id: EventId.make(`event:request:${id}`),
          type: "runtime-request.updated",
          threadId,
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
            runId: null,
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
            questions: [{ id: "color", ...color }],
            responseMode: "message",
          },
        },
      ],
    });
    return requestId;
  });

it.effect("ask records a pending t3_question on the active run of the caller thread", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:question-ask");
    const run = yield* startRun(threadId);

    const asked = yield* call(threadId, { action: "ask", questions: [color, size] });

    assert.isFalse(asked.isFailure);
    assert.equal(asked.result.status, "pending");
    assert.match(asked.result.requestId, /^t3-question:mcp:/);
    const { runtimeRequests, nodes } = yield* projection(threadId);
    const request = runtimeRequests.find((candidate) => candidate.id === asked.result.requestId);
    assert.deepInclude(request, {
      kind: "user_input",
      status: "pending",
      responseCapability: { type: "message" },
      origin: "t3_question",
    });
    const node = nodes.find((candidate) => candidate.id === request?.nodeId);
    assert.equal(node?.runId, run.id);
    assert.equal(node?.parentNodeId, run.rootNodeId);
    const item = yield* questionItem(threadId, asked.result.requestId);
    assert.equal(item.revision, 1);
    assert.deepEqual(item.questions, [
      {
        id: "question-1",
        header: "Color",
        question: "Which color?",
        options: [
          { label: "Red", description: "Warm" },
          { label: "Blue", description: "Cool" },
        ],
        allowCustomAnswer: true,
      },
      {
        id: "question-2",
        header: "Size",
        question: "Which size?",
        options: [
          { label: "Small", description: "Fits in a pocket" },
          { label: "Large", description: "Fills a shelf" },
        ],
        multiSelect: true,
        allowCustomAnswer: true,
      },
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("ask with the same clientRequestId twice returns one question", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:question-retry");
    yield* startRun(threadId);

    const first = yield* call(threadId, {
      action: "ask",
      questions: [color],
      clientRequestId: "retry-key",
    });
    const second = yield* call(threadId, {
      action: "ask",
      questions: [color],
      clientRequestId: "retry-key",
    });

    assert.isFalse(first.isFailure);
    assert.deepEqual(second.result, first.result);
    const { runtimeRequests } = yield* projection(threadId);
    assert.equal(runtimeRequests.filter((request) => request.origin === "t3_question").length, 1);
  }).pipe(Effect.provide(layerTest)),
);

// The access check of `actsAsCaller` refuses first, so the handler's own message is a fallback.
it.effect("ask without an active run fails with a message the agent can act on", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:question-idle");
    yield* createThread(threadId);

    const asked = yield* call(threadId, { action: "ask", questions: [color] });

    assert.deepInclude(asked, { isFailure: true, failureOrigin: "handler" });
    assert.equal(asked.result.code, "parent_not_active");
    assert.equal(asked.result.message, "The calling provider no longer owns an active thread run.");
    const { runtimeRequests } = yield* projection(threadId);
    assert.equal(runtimeRequests.length, 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("amend returns revision 2 and replaces the questions", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:question-amend");
    yield* startRun(threadId);
    const asked = yield* call(threadId, { action: "ask", questions: [color] });

    const amended = yield* call(threadId, {
      action: "amend",
      requestId: asked.result.requestId,
      questions: [size],
      note: "Asked about size instead",
    });

    assert.isFalse(amended.isFailure);
    assert.deepEqual(amended.result, { requestId: asked.result.requestId, revision: 2 });
    const item = yield* questionItem(threadId, asked.result.requestId);
    assert.equal(item.amendNote, "Asked about size instead");
    assert.deepEqual(
      item.questions.map((question) => question.header),
      ["Size"],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("withdraw resolves the question, and a later amend fails", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:question-withdraw");
    yield* startRun(threadId);
    const asked = yield* call(threadId, { action: "ask", questions: [color] });

    const withdrawn = yield* call(threadId, {
      action: "withdraw",
      requestId: asked.result.requestId,
      note: "Found it in the plan",
    });

    assert.isFalse(withdrawn.isFailure);
    assert.deepEqual(withdrawn.result, { requestId: asked.result.requestId, status: "withdrawn" });
    const { runtimeRequests } = yield* projection(threadId);
    const request = runtimeRequests.find((candidate) => candidate.id === asked.result.requestId);
    assert.equal(request?.status, "resolved");
    assert.equal(request?.decision, "cancel");
    const amended = yield* call(threadId, {
      action: "amend",
      requestId: asked.result.requestId,
      questions: [color],
    });
    assert.isTrue(amended.isFailure);
    assert.equal(
      amended.result.message,
      `Question ${asked.result.requestId} is no longer open: it was dismissed or withdrawn.`,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("list returns only the open t3_question questions of the caller thread", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:question-list");
    const otherThreadId = ThreadId.make("thread:question-list-other");
    yield* startRun(threadId);
    yield* startRun(otherThreadId);
    const open = yield* call(threadId, { action: "ask", questions: [color, size] });
    const withdrawn = yield* call(threadId, { action: "ask", questions: [color] });
    yield* call(threadId, { action: "withdraw", requestId: withdrawn.result.requestId });
    const answered = yield* call(threadId, { action: "ask", questions: [color] });
    yield* Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
      orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("answer:question-list"),
        threadId,
        requestId: answered.result.requestId,
        answers: { "question-1": "Red" },
      }),
    );
    yield* seedCodexQuestion(threadId, "request:codex-async");
    yield* call(otherThreadId, { action: "ask", questions: [color] });

    const listed = yield* call(threadId, { action: "list" });

    assert.isFalse(listed.isFailure);
    assert.equal(listed.result.questions.length, 1);
    assert.deepInclude(listed.result.questions[0], {
      requestId: open.result.requestId,
      revision: 1,
      headers: ["Color", "Size"],
    });
    assert.isTrue(DateTime.isDateTime(listed.result.questions[0].createdAt));
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  ["no questions", { action: "ask", questions: [] }],
  ["five questions", { action: "ask", questions: [color, color, color, color, color] }],
  [
    "a question with one option",
    { action: "ask", questions: [{ ...color, options: [color.options[0]] }] },
  ],
] as const)("ask rejects %s", ([, params]) =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:question-invalid");
    yield* startRun(threadId);

    const rejected = yield* call(threadId, params);

    assert.isTrue(rejected.isFailure);
    assert.equal(rejected.failureOrigin, "parameters");
    const { runtimeRequests } = yield* projection(threadId);
    assert.equal(runtimeRequests.length, 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("amend and withdraw need requestId", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:question-required");
    yield* startRun(threadId);

    const amended = yield* call(threadId, { action: "amend", questions: [color] });
    const withdrawn = yield* call(threadId, { action: "withdraw" });

    assert.equal(amended.result.message, "`amend` needs `requestId`.");
    assert.equal(withdrawn.result.message, "`withdraw` needs `requestId`.");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("amend and withdraw cannot reach a question of another thread", () =>
  Effect.gen(function* () {
    const threadA = ThreadId.make("thread:question-owner-a");
    const threadB = ThreadId.make("thread:question-owner-b");
    yield* startRun(threadA);
    yield* startRun(threadB);
    const asked = yield* call(threadB, { action: "ask", questions: [color] });
    const before = yield* questionItem(threadB, asked.result.requestId);

    const amended = yield* call(threadA, {
      action: "amend",
      requestId: asked.result.requestId,
      questions: [size],
    });
    const withdrawn = yield* call(threadA, {
      action: "withdraw",
      requestId: asked.result.requestId,
    });

    assert.isTrue(amended.isFailure);
    assert.equal(amended.result.message, `Question ${asked.result.requestId} was not found.`);
    assert.isTrue(withdrawn.isFailure);
    assert.equal(withdrawn.result.message, `Question ${asked.result.requestId} was not found.`);
    assert.deepEqual(yield* questionItem(threadB, asked.result.requestId), before);
    const request = (yield* projection(threadB)).runtimeRequests.find(
      (candidate) => candidate.id === asked.result.requestId,
    );
    assert.equal(request?.status, "pending");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("amend and withdraw refuse a question that t3_question did not ask", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:question-codex");
    yield* startRun(threadId);
    const requestId = yield* seedCodexQuestion(threadId, "request:codex-owned");

    const amended = yield* call(threadId, { action: "amend", requestId, questions: [size] });
    const withdrawn = yield* call(threadId, { action: "withdraw", requestId });

    assert.isTrue(amended.isFailure);
    assert.equal(amended.result.message, "Question request:codex-owned was not found.");
    assert.isTrue(withdrawn.isFailure);
    assert.equal(withdrawn.result.message, "Question request:codex-owned was not found.");
    const item = yield* questionItem(threadId, requestId);
    assert.deepEqual(
      item.questions.map((question) => question.header),
      ["Color"],
    );
    const request = (yield* projection(threadId)).runtimeRequests.find(
      (candidate) => candidate.id === requestId,
    );
    assert.equal(request?.status, "pending");
  }).pipe(Effect.provide(layerTest)),
);

// A native Claude subagent runs in its parent's provider session, so its MCP calls carry the
// parent's scope. The child thread here stands in for the subagent's own thread.
it.effect("a native subagent's ask lands on the parent thread", () =>
  Effect.gen(function* () {
    const parentThreadId = ThreadId.make("thread:question-parent");
    const childThreadId = ThreadId.make("thread:question-native-child");
    const parentRun = yield* startRun(parentThreadId);
    yield* startRun(childThreadId);

    const asked = yield* callIn(scopeOf(parentThreadId), { action: "ask", questions: [color] });

    assert.isFalse(asked.isFailure);
    const parentRequest = (yield* projection(parentThreadId)).runtimeRequests.find(
      (candidate) => candidate.id === asked.result.requestId,
    );
    assert.equal(parentRequest?.origin, "t3_question");
    assert.equal((yield* questionItem(parentThreadId, asked.result.requestId)).runId, parentRun.id);
    assert.deepEqual((yield* projection(childThreadId)).runtimeRequests, []);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("an outside MCP client, with no calling thread, is refused", () =>
  Effect.gen(function* () {
    const asked = yield* callIn(
      {
        ...scopeOf(ThreadId.make("thread:unused")),
        thread: undefined,
        client: { sessionId: "client-session", label: "Outside client", access: "full-access" },
      },
      { action: "ask", questions: [color] },
    );

    assert.isTrue(asked.isFailure);
    assert.equal(asked.result.code, "thread_credential_required");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("ask retried after the question was answered returns status closed", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:question-retry-answered");
    yield* startRun(threadId);
    const first = yield* call(threadId, {
      action: "ask",
      questions: [color],
      clientRequestId: "answered-key",
    });
    yield* Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
      orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("answer:question-retry-answered"),
        threadId,
        requestId: first.result.requestId,
        answers: { "question-1": "Blue" },
      }),
    );

    const retried = yield* call(threadId, {
      action: "ask",
      questions: [color],
      clientRequestId: "answered-key",
    });

    assert.isFalse(retried.isFailure);
    assert.deepEqual(retried.result, { requestId: first.result.requestId, status: "closed" });
    const { runtimeRequests } = yield* projection(threadId);
    assert.equal(runtimeRequests.length, 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("ask rejects text over its length limit", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:question-too-long");
    yield* startRun(threadId);

    const rejected = yield* call(threadId, {
      action: "ask",
      questions: [{ ...color, header: "h".repeat(81) }],
    });

    assert.isTrue(rejected.isFailure);
    assert.equal(rejected.failureOrigin, "parameters");
  }).pipe(Effect.provide(layerTest)),
);
