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
  OrchestratorMcpFailure,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { compactDynamicToolOutput } from "@t3tools/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import { resolveAttachmentPathById } from "../../../attachmentStore.ts";
import * as ServerConfig from "../../../config.ts";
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
import { layerHtmlRender } from "../../../htmlRender/testkit.ts";
import { partialAsk } from "./question.ts";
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
  Layer.provideMerge(layerHtmlRender()),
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

const scope = {
  header: "Scope",
  question: "Which scope?",
  options: [
    { label: "Server", description: "Only the server" },
    { label: "All", description: "Server and web" },
  ],
};

/** The request id of the first question of an ask. */
const firstId = (asked: { readonly result: any }): RuntimeRequestId =>
  asked.result.requests[0].requestId;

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

it.effect("ask records one pending request per question on the caller thread, in order", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:question-ask");
    const run = yield* startRun(threadId);

    const asked = yield* call(threadId, { action: "ask", questions: [color, size, scope] });

    assert.isFalse(asked.isFailure);
    assert.deepEqual(
      asked.result.requests.map((request: any) => [request.header, request.status]),
      [
        ["Color", "pending"],
        ["Size", "pending"],
        ["Scope", "pending"],
      ],
    );
    const requestIds: ReadonlyArray<string> = asked.result.requests.map(
      (request: any) => request.requestId,
    );
    assert.equal(new Set(requestIds).size, 3);
    for (const requestId of requestIds) assert.match(requestId, /^t3-question:mcp:/);
    const { runtimeRequests, nodes } = yield* projection(threadId);
    assert.equal(runtimeRequests.length, 3);
    for (const requestId of requestIds) {
      const request = runtimeRequests.find((candidate) => candidate.id === requestId);
      assert.deepInclude(request, {
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
        origin: "t3_question",
      });
      const node = nodes.find((candidate) => candidate.id === request?.nodeId);
      assert.equal(node?.runId, run.id);
      assert.equal(node?.parentNodeId, run.rootNodeId);
    }
    const first = yield* questionItem(threadId, requestIds[0]!);
    assert.equal(first.revision, 1);
    assert.deepEqual(first.questions, [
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
    ]);
    assert.deepEqual((yield* questionItem(threadId, requestIds[1]!)).questions, [
      {
        id: "question-1",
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
    assert.deepEqual(
      (yield* questionItem(threadId, requestIds[2]!)).questions.map((question) => [
        question.id,
        question.header,
      ]),
      [["question-1", "Scope"]],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("ask retried with the same clientRequestId returns the same requests", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:question-retry");
    yield* startRun(threadId);
    const ask = (clientRequestId: string) =>
      call(threadId, { action: "ask", questions: [color, size, scope], clientRequestId });

    const first = yield* ask("retry-key");
    const second = yield* ask("retry-key");

    assert.isFalse(first.isFailure);
    assert.isFalse(second.isFailure);
    assert.equal(first.result.requests.length, 3);
    assert.deepEqual(second.result, first.result);
    const t3Questions = (yield* projection(threadId)).runtimeRequests.filter(
      (request) => request.origin === "t3_question",
    );
    assert.equal(t3Questions.length, 3);

    const other = yield* ask("other-key");

    assert.isFalse(other.isFailure);
    const otherIds = other.result.requests.map((request: any) => request.requestId);
    const firstIds = first.result.requests.map((request: any) => request.requestId);
    assert.isTrue(otherIds.every((requestId: string) => !firstIds.includes(requestId)));
    assert.equal(
      (yield* projection(threadId)).runtimeRequests.filter(
        (request) => request.origin === "t3_question",
      ).length,
      6,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("ask with a long clientRequestId keeps every request id short enough to compact", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:question-long-key");
    yield* startRun(threadId);
    const ask = (clientRequestId: string) =>
      call(threadId, { action: "ask", questions: [color, size, scope], clientRequestId });

    // 100 characters each; the second one is 300 bytes once URI-encoded.
    for (const key of ["k".repeat(100), "鍵".repeat(100)]) {
      const asked = yield* ask(key);
      assert.isFalse(asked.isFailure);
      const requestIds: ReadonlyArray<string> = asked.result.requests.map(
        (request: any) => request.requestId,
      );
      assert.equal(requestIds.length, 3);
      for (const requestId of requestIds) assert.isAtMost(requestId.length, 120);
      assert.deepEqual(compactDynamicToolOutput(asked.result)?.requests, [
        { requestId: requestIds[0] },
        { requestId: requestIds[1] },
        { requestId: requestIds[2] },
      ]);
      assert.deepEqual((yield* ask(key)).result, asked.result);
    }
    assert.equal((yield* projection(threadId)).runtimeRequests.length, 6);
  }).pipe(Effect.provide(layerTest)),
);

// The state after "Color records, Size fails": only position 1 of key "k" exists.
it.effect("a retry that drops a recorded question fails instead of skipping one", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:question-retry-shifted");
    yield* startRun(threadId);
    const first = yield* call(threadId, {
      action: "ask",
      questions: [color],
      clientRequestId: "k",
    });

    const shifted = yield* call(threadId, {
      action: "ask",
      questions: [size, scope],
      clientRequestId: "k",
    });

    assert.deepInclude(shifted, { isFailure: true, failureOrigin: "handler" });
    assert.equal(shifted.result.code, "invalid_request");
    assert.equal(
      shifted.result.message,
      'Question 1 ("Size") does not match question 1 already asked with this clientRequestId ("Color"). Nothing was recorded. A retry must send the same full list of questions in the same order with the same clientRequestId. To ask other questions, use a new clientRequestId.',
    );
    assert.equal((yield* projection(threadId)).runtimeRequests.length, 1);

    // The same full list records the rest and returns the stored first request.
    const full = yield* call(threadId, {
      action: "ask",
      questions: [color, size, scope],
      clientRequestId: "k",
    });
    assert.isFalse(full.isFailure);
    assert.deepEqual(
      full.result.requests.map((request: any) => [request.header, request.status]),
      [
        ["Color", "pending"],
        ["Size", "pending"],
        ["Scope", "pending"],
      ],
    );
    assert.equal(full.result.requests[0].requestId, firstId(first));
    assert.equal((yield* projection(threadId)).runtimeRequests.length, 3);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a retry after an amend returns the amended header", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:question-retry-amended");
    yield* startRun(threadId);
    const asked = yield* call(threadId, {
      action: "ask",
      questions: [color],
      clientRequestId: "k",
    });
    yield* call(threadId, { action: "amend", requestId: firstId(asked), questions: [size] });

    const retried = yield* call(threadId, {
      action: "ask",
      questions: [color],
      clientRequestId: "k",
    });

    assert.deepEqual(retried.result, {
      requests: [{ requestId: firstId(asked), header: "Size", status: "pending" }],
    });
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

it.effect("stores only the HTML reference and keeps, replaces or clears it on amend", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:question-html");
    yield* startRun(threadId);
    const asked = yield* call(threadId, {
      action: "ask",
      questions: [{ ...color, html: "<button>Before</button>" }, size],
    });
    assert.isFalse(asked.isFailure);
    const requestId = firstId(asked);
    const read = () =>
      questionItem(threadId, requestId).pipe(Effect.map((item) => item.questions[0]!));
    const original = yield* read();
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const page = resolveAttachmentPathById({
      attachmentsDir,
      attachmentId: original.htmlRender!.attachmentId,
    });
    const fs = yield* FileSystem.FileSystem;
    const html = yield* fs.readFileString(page!);
    assert.include(html, "<button>Before</button>");
    assert.include(html, '<style id="t3-theme">');
    assert.notProperty(original, "html");
    assert.isUndefined(
      (yield* questionItem(threadId, asked.result.requests[1].requestId)).questions[0]?.htmlRender,
    );
    const amend = (html?: string) =>
      call(threadId, { action: "amend", requestId, questions: [{ ...color, html }] });
    yield* amend();
    assert.deepEqual((yield* read()).htmlRender, original.htmlRender);
    const invalid = yield* amend('<img src="/missing.png">');
    assert.equal(invalid.result.code, "invalid_request");
    assert.deepEqual((yield* read()).htmlRender, original.htmlRender);
    yield* amend("<button>After</button>");
    const replaced = yield* read();
    assert.isDefined(replaced.htmlRender);
    assert.notEqual(replaced.htmlRender?.attachmentId, original.htmlRender?.attachmentId);
    yield* amend("");
    assert.isUndefined((yield* read()).htmlRender);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("amend replaces the one question of one request and leaves its siblings", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:question-amend");
    yield* startRun(threadId);
    const asked = yield* call(threadId, { action: "ask", questions: [color, scope] });
    const [colorId, scopeId] = asked.result.requests.map((request: any) => request.requestId);
    const siblingBefore = yield* questionItem(threadId, scopeId);

    const amended = yield* call(threadId, {
      action: "amend",
      requestId: colorId,
      questions: [size],
      note: "Asked about size instead",
    });

    assert.isFalse(amended.isFailure);
    assert.deepEqual(amended.result, { requestId: colorId, revision: 2 });
    const item = yield* questionItem(threadId, colorId);
    assert.equal(item.amendNote, "Asked about size instead");
    assert.deepEqual(
      item.questions.map((question) => [question.id, question.header]),
      [["question-1", "Size"]],
    );
    assert.deepEqual(yield* questionItem(threadId, scopeId), siblingBefore);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("amend with more than one question fails and changes nothing", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:question-amend-many");
    yield* startRun(threadId);
    const asked = yield* call(threadId, { action: "ask", questions: [color] });
    const before = yield* questionItem(threadId, firstId(asked));

    const amended = yield* call(threadId, {
      action: "amend",
      requestId: firstId(asked),
      questions: [color, size],
    });

    assert.deepInclude(amended, { isFailure: true, failureOrigin: "handler" });
    assert.equal(amended.result.code, "invalid_request");
    assert.equal(
      amended.result.message,
      "`amend` takes exactly one question: pass `questions` with one item. Each requestId holds one question. To ask more questions, call `ask`.",
    );
    assert.deepEqual(yield* questionItem(threadId, firstId(asked)), before);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "withdraw resolves one request, leaves its siblings pending, and a later amend fails",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:question-withdraw");
      yield* startRun(threadId);
      const askedAll = yield* call(threadId, { action: "ask", questions: [color, size, scope] });
      const asked = { result: askedAll.result.requests[0] };
      const siblingIds = askedAll.result.requests.slice(1).map((request: any) => request.requestId);

      const withdrawn = yield* call(threadId, {
        action: "withdraw",
        requestId: asked.result.requestId,
        note: "Found it in the plan",
      });

      assert.isFalse(withdrawn.isFailure);
      assert.deepEqual(withdrawn.result, {
        requestId: asked.result.requestId,
        status: "withdrawn",
      });
      const { runtimeRequests } = yield* projection(threadId);
      const request = runtimeRequests.find((candidate) => candidate.id === asked.result.requestId);
      assert.equal(request?.status, "resolved");
      assert.equal(request?.decision, "cancel");
      assert.deepEqual(
        siblingIds.map(
          (siblingId: string) =>
            runtimeRequests.find((candidate) => candidate.id === siblingId)?.status,
        ),
        ["pending", "pending"],
      );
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
    yield* call(threadId, { action: "withdraw", requestId: firstId(withdrawn) });
    const answered = yield* call(threadId, { action: "ask", questions: [color] });
    yield* Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
      orchestrator.dispatch({
        type: "runtime-request.respond",
        commandId: CommandId.make("answer:question-list"),
        threadId,
        requestId: firstId(answered),
        answers: { "question-1": "Red" },
      }),
    );
    yield* seedCodexQuestion(threadId, "request:codex-async");
    yield* call(otherThreadId, { action: "ask", questions: [color] });

    const listed = yield* call(threadId, { action: "list" });

    assert.isFalse(listed.isFailure);
    assert.deepEqual(
      listed.result.questions.map((question: any) => [
        question.requestId,
        question.revision,
        question.headers,
      ]),
      [
        [open.result.requests[0].requestId, 1, ["Color"]],
        [open.result.requests[1].requestId, 1, ["Size"]],
      ],
    );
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
    const before = yield* questionItem(threadB, firstId(asked));

    const amended = yield* call(threadA, {
      action: "amend",
      requestId: firstId(asked),
      questions: [size],
    });
    const withdrawn = yield* call(threadA, {
      action: "withdraw",
      requestId: firstId(asked),
    });

    assert.isTrue(amended.isFailure);
    assert.equal(amended.result.message, `Question ${firstId(asked)} was not found.`);
    assert.isTrue(withdrawn.isFailure);
    assert.equal(withdrawn.result.message, `Question ${firstId(asked)} was not found.`);
    assert.deepEqual(yield* questionItem(threadB, firstId(asked)), before);
    const request = (yield* projection(threadB)).runtimeRequests.find(
      (candidate) => candidate.id === firstId(asked),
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
      (candidate) => candidate.id === firstId(asked),
    );
    assert.equal(parentRequest?.origin, "t3_question");
    assert.equal((yield* questionItem(parentThreadId, firstId(asked))).runId, parentRun.id);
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
        requestId: firstId(first),
        answers: { "question-1": "Blue" },
      }),
    );

    const retried = yield* call(threadId, {
      action: "ask",
      questions: [color],
      clientRequestId: "answered-key",
    });

    assert.isFalse(retried.isFailure);
    assert.deepEqual(retried.result, {
      requests: [{ requestId: firstId(first), header: "Color", status: "closed" }],
    });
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

it("a failed ask names the questions it recorded and the ones it did not", () => {
  const requests = [
    { requestId: RuntimeRequestId.make("request:color"), header: "Color", status: "pending" },
    { requestId: RuntimeRequestId.make("request:size"), header: "Size", status: "closed" },
    { requestId: RuntimeRequestId.make("request:scope"), header: "Scope", status: "missing" },
  ] as const;
  const cause = new OrchestratorMcpFailure({ code: "orchestration_error", message: "Run ended." });

  const retryable = partialAsk(requests, cause, "key");
  const random = partialAsk(requests, cause, undefined);

  assert.equal(retryable.code, "orchestration_error");
  assert.equal(
    retryable.message,
    'Recorded 2 of 3 questions: "Color" as request:color, "Size" as request:size. Not recorded: "Scope". Run ended. To record the rest, call ask again with the same clientRequestId and the same full list of questions in the same order; the recorded ones are not asked twice.',
  );
  assert.equal(
    random.message,
    'Recorded 2 of 3 questions: "Color" as request:color, "Size" as request:size. Not recorded: "Scope". Run ended. Ask again only the questions that were not recorded.',
  );
});

/** A temporary folder with two images, a text file and a folder whose name ends in `.png`. */
const mediaFolder = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-question-media-" });
  const file = (name: string) => path.join(root, name);
  yield* fileSystem.writeFileString(file("before.png"), "png");
  yield* fileSystem.writeFileString(file("after.JPG"), "jpg");
  yield* fileSystem.writeFileString(file("notes.txt"), "text");
  yield* fileSystem.makeDirectory(file("folder.png"));
  return file;
});

it.effect("ask records the explanation and the images; amend replaces, keeps or clears them", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:question-media");
    yield* startRun(threadId);
    const file = yield* mediaFolder;

    const asked = yield* call(threadId, {
      action: "ask",
      questions: [
        {
          ...color,
          explanation: "## Background\n\nRed matches the **logo**.",
          images: [file("before.png"), file("after.JPG")],
        },
      ],
    });

    assert.isFalse(asked.isFailure);
    assert.deepEqual((yield* questionItem(threadId, firstId(asked))).questions, [
      {
        id: "question-1",
        header: "Color",
        question: "Which color?",
        options: [
          { label: "Red", description: "Warm" },
          { label: "Blue", description: "Cool" },
        ],
        allowCustomAnswer: true,
        explanation: "## Background\n\nRed matches the **logo**.",
        images: [file("before.png"), file("after.JPG")],
      },
    ]);

    const amended = yield* call(threadId, {
      action: "amend",
      requestId: firstId(asked),
      questions: [
        { ...color, explanation: "Only the new screenshot.", images: [file("after.JPG")] },
      ],
    });
    assert.isFalse(amended.isFailure);
    const replaced = (yield* questionItem(threadId, firstId(asked))).questions[0];
    assert.equal(replaced?.explanation, "Only the new screenshot.");
    assert.deepEqual(replaced?.images, [file("after.JPG")]);

    // Omitted fields stay: the agent fixes the text without sending them again.
    const kept = yield* call(threadId, {
      action: "amend",
      requestId: firstId(asked),
      questions: [{ ...color, question: "Which color for the logo?" }],
    });
    assert.isFalse(kept.isFailure);
    const keptQuestion = (yield* questionItem(threadId, firstId(asked))).questions[0];
    assert.equal(keptQuestion?.question, "Which color for the logo?");
    assert.equal(keptQuestion?.explanation, "Only the new screenshot.");
    assert.deepEqual(keptQuestion?.images, [file("after.JPG")]);

    // Empty values clear them.
    const cleared = yield* call(threadId, {
      action: "amend",
      requestId: firstId(asked),
      questions: [{ ...color, explanation: "", images: [] }],
    });
    assert.isFalse(cleared.isFailure);
    assert.deepEqual(cleared.result, { requestId: firstId(asked), revision: 4 });
    const clearedQuestion = (yield* questionItem(threadId, firstId(asked))).questions[0];
    assert.isFalse(clearedQuestion !== undefined && "explanation" in clearedQuestion);
    assert.isFalse(clearedQuestion !== undefined && "images" in clearedQuestion);
    assert.equal(clearedQuestion?.question, "Which color?");
  }).pipe(Effect.provide(layerTest)),
);

const badImages: ReadonlyArray<{
  readonly name: string;
  readonly images: (file: (name: string) => string) => ReadonlyArray<string>;
  readonly message: (file: (name: string) => string) => string;
}> = [
  {
    name: "a relative path",
    images: () => ["shots/before.png"],
    message: () =>
      'Question 1 ("Color"): image "shots/before.png" is not an absolute path. Pass the absolute path of the image file.',
  },
  {
    name: "a file that is not an image",
    images: (file) => [file("notes.txt")],
    message: (file) =>
      `Question 1 ("Color"): "${file("notes.txt")}" is not an image file. Use a png, jpg, jpeg, gif, webp, avif or svg file.`,
  },
  {
    name: "a missing file",
    images: (file) => [file("missing.png")],
    message: (file) =>
      `Question 1 ("Color"): image "${file("missing.png")}" does not exist or is not a regular file. Save the image first, then pass its path.`,
  },
  {
    name: "a folder",
    images: (file) => [file("folder.png")],
    message: (file) =>
      `Question 1 ("Color"): image "${file("folder.png")}" does not exist or is not a regular file. Save the image first, then pass its path.`,
  },
  {
    name: "7 images",
    images: (file) => Array.from({ length: 7 }, () => file("before.png")),
    message: () => 'Question 1 ("Color") has 7 images. Attach at most 6.',
  },
];

it.effect.each(badImages)("ask and amend with $name fail and record nothing", (bad) =>
  Effect.gen(function* () {
    const threadId = ThreadId.make(`thread:question-bad-image:${bad.name}`);
    yield* startRun(threadId);
    const file = yield* mediaFolder;
    const images = bad.images(file);

    const asked = yield* call(threadId, {
      action: "ask",
      questions: [{ ...color, explanation: "Background", images }],
    });

    assert.deepInclude(asked, { isFailure: true, failureOrigin: "handler" });
    assert.equal(asked.result.code, "invalid_request");
    assert.equal(asked.result.message, `${bad.message(file)} Nothing was recorded.`);
    assert.equal((yield* projection(threadId)).runtimeRequests.length, 0);

    const recorded = yield* call(threadId, { action: "ask", questions: [color] });
    const before = yield* questionItem(threadId, firstId(recorded));
    const amended = yield* call(threadId, {
      action: "amend",
      requestId: firstId(recorded),
      questions: [{ ...color, images }],
    });
    assert.equal(amended.result.code, "invalid_request");
    assert.equal(amended.result.message, `${bad.message(file)} The question was not changed.`);
    assert.deepEqual(yield* questionItem(threadId, firstId(recorded)), before);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("ask rejects an explanation over 8000 characters", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:question-long-explanation");
    yield* startRun(threadId);

    const rejected = yield* call(threadId, {
      action: "ask",
      questions: [{ ...color, explanation: "e".repeat(8001) }],
    });

    assert.deepInclude(rejected, { isFailure: true, failureOrigin: "parameters" });
    assert.equal((yield* projection(threadId)).runtimeRequests.length, 0);
  }).pipe(Effect.provide(layerTest)),
);
