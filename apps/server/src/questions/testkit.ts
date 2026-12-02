/** Test helpers for open questions: an orchestrator on an in-memory database and seeded questions. */
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2Run,
  type OrchestrationV2UserInputQuestion,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RuntimeRequestId,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as QuestionsService from "./QuestionsService.ts";

const driver = ProviderDriverKind.make("codex");
export const instanceId = ProviderInstanceId.make("codex");
export const model = "gpt-5.1-codex";
export const projectId = ProjectId.make("project:questions");

const layerDatabase = SqlitePersistence.layerMemory;
/** The effect worker does not run, so each run stays in preparation, which counts as active. */
export const layerOrchestrator = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "questions" },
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
export const layerTest = QuestionsService.layer.pipe(Layer.provideMerge(layerOrchestrator));

export const colorQuestion: OrchestrationV2UserInputQuestion = {
  id: "color",
  header: "Color",
  question: "Which color?",
  options: [
    { label: "Red", description: "Warm" },
    { label: "Blue", description: "Cool" },
  ],
};
export const sizeQuestion: OrchestrationV2UserInputQuestion = {
  id: "size",
  header: "Size",
  question: "Which size?",
  options: [{ label: "Small", description: "Fits in a pocket" }],
};

export const insertProject = Effect.fn("questionsTest.insertProject")(function* (title: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      INSERT INTO projection_projects
        (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES (${projectId}, ${title}, '/questions', '[]', '1970-01-01T00:00:00.000Z',
        '1970-01-01T00:00:00.000Z')
    `;
});

/** Creates a thread and starts a run on it. The run stays active. */
export const startRun = Effect.fn("questionsTest.startRun")(function* (
  threadId: ThreadId,
  title: string,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${threadId}`),
    threadId,
    projectId,
    title,
    modelSelection: { instanceId, model },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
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

/** Asks a `t3_question` question on the run, as the MCP tool does. */
export const recordQuestion = Effect.fn("questionsTest.recordQuestion")(function* (
  threadId: ThreadId,
  runId: OrchestrationV2Run["id"],
  id: string,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "user_input.record",
    commandId: CommandId.make(`record:${id}`),
    threadId,
    runId,
    requestId: RuntimeRequestId.make(id),
    questions: [colorQuestion],
  });
  return RuntimeRequestId.make(id);
});

/**
 * A provider question without an origin. A "message" question is a Codex async
 * question. A "live" question blocks the provider turn.
 */
export const seedProviderQuestion = Effect.fn("questionsTest.seedProviderQuestion")(function* (
  threadId: ThreadId,
  run: OrchestrationV2Run,
  id: string,
  capability: "message" | "live",
) {
  const now = yield* DateTime.now;
  const nodeId = NodeId.make(`node:${id}`);
  const requestId = RuntimeRequestId.make(id);
  yield* (yield* EventSink.EventSinkV2).write({
    events: [
      {
        id: EventId.make(`event:node:${id}`),
        type: "node.updated",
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
          kind: "user_input_request",
          status: "waiting",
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
      {
        id: EventId.make(`event:request:${id}`),
        type: "runtime-request.updated",
        threadId,
        runId: run.id,
        nodeId,
        occurredAt: now,
        payload: {
          id: requestId,
          nodeId,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability:
            capability === "message"
              ? { type: "message" }
              : { type: "live", providerSessionId: ProviderSessionId.make(`session:${id}`) },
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
          runId: run.id,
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
          questions: [sizeQuestion],
          ...(capability === "message" ? { responseMode: "message" as const } : {}),
        },
      },
    ],
  });
  return requestId;
});
