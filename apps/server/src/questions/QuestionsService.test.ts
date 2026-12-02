import { assert, it } from "@effect/vitest";
import {
  CommandId,
  type QuestionList,
  type QuestionListItem,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as QuestionsService from "./QuestionsService.ts";
import {
  colorQuestion,
  insertProject,
  instanceId,
  layerOrchestrator,
  layerTest,
  model,
  projectId,
  recordQuestion,
  seedProviderQuestion,
  sizeQuestion,
  startRun,
} from "./testkit.ts";

const dispatch = (command: Parameters<Orchestrator.OrchestratorV2["Service"]["dispatch"]>[0]) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    return yield* orchestrator.dispatch(command);
  });

const idsOf = (list: QuestionList) => list.questions.map((question) => question.requestId);

it.effect("lists open message-mode questions of live threads, oldest first", () =>
  Effect.gen(function* () {
    const questions = yield* QuestionsService.QuestionsService;
    yield* insertProject("Inbox project");
    const first = ThreadId.make("thread:list-first");
    const second = ThreadId.make("thread:list-second");
    const archived = ThreadId.make("thread:list-archived");
    const deleted = ThreadId.make("thread:list-deleted");
    const firstRun = yield* startRun(first, "First worker");
    const secondRun = yield* startRun(second, "Second worker");
    const archivedRun = yield* startRun(archived, "Archived worker");
    const deletedRun = yield* startRun(deleted, "Deleted worker");

    const codexAt = yield* DateTime.now;
    yield* seedProviderQuestion(second, secondRun, "request:codex", "message");
    yield* TestClock.adjust("1 minute");
    const t3At = yield* DateTime.now;
    yield* recordQuestion(first, firstRun.id, "request:t3");
    yield* TestClock.adjust("1 minute");
    // Excluded: a live (blocking) question, an answered one, a withdrawn one,
    // and questions on an archived and on a deleted thread.
    yield* seedProviderQuestion(first, firstRun, "request:live", "live");
    yield* recordQuestion(first, firstRun.id, "request:answered");
    yield* dispatch({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer:answered"),
      threadId: first,
      requestId: RuntimeRequestId.make("request:answered"),
      answers: { color: "Red" },
    });
    yield* recordQuestion(second, secondRun.id, "request:withdrawn");
    yield* dispatch({
      type: "user_input.withdraw",
      commandId: CommandId.make("withdraw:withdrawn"),
      threadId: second,
      requestId: RuntimeRequestId.make("request:withdrawn"),
    });
    yield* recordQuestion(archived, archivedRun.id, "request:archived");
    yield* dispatch({
      type: "thread.archive",
      commandId: CommandId.make("archive:list"),
      threadId: archived,
    });
    yield* recordQuestion(deleted, deletedRun.id, "request:deleted");
    const sql = yield* SqlClient.SqlClient;
    // The delete command needs workers this test does not run; the list reads only this column.
    yield* sql`
      UPDATE orchestration_v2_projection_threads
      SET deleted_at = '1970-01-01T01:00:00.000Z'
      WHERE thread_id = ${deleted}
    `;

    const expectedCodex: QuestionListItem = {
      requestId: RuntimeRequestId.make("request:codex"),
      threadId: second,
      threadTitle: "Second worker",
      projectId,
      projectTitle: "Inbox project",
      providerInstanceId: instanceId,
      model,
      createdAt: codexAt,
      updatedAt: codexAt,
      revision: 1,
      questions: [sizeQuestion],
      responseMode: "message",
    };
    const expectedT3: QuestionListItem = {
      requestId: RuntimeRequestId.make("request:t3"),
      threadId: first,
      threadTitle: "First worker",
      projectId,
      projectTitle: "Inbox project",
      providerInstanceId: instanceId,
      model,
      createdAt: t3At,
      updatedAt: t3At,
      origin: "t3_question",
      revision: 1,
      questions: [colorQuestion],
      responseMode: "message",
    };
    assert.deepEqual(yield* questions.list(), { questions: [expectedCodex, expectedT3] });

    // An amend changes the questions, the revision and the note of the same item.
    yield* TestClock.adjust("1 minute");
    const amendAt = yield* DateTime.now;
    yield* dispatch({
      type: "user_input.amend",
      commandId: CommandId.make("amend:t3"),
      threadId: first,
      requestId: RuntimeRequestId.make("request:t3"),
      questions: [colorQuestion, sizeQuestion],
      note: "Added a size",
    });
    // An unarchive brings the archived thread's question back.
    yield* dispatch({
      type: "thread.unarchive",
      commandId: CommandId.make("unarchive:list"),
      threadId: archived,
    });
    const after = yield* questions.list();
    assert.deepEqual(idsOf(after), ["request:codex", "request:t3", "request:archived"]);
    assert.deepEqual(after.questions[1], {
      ...expectedT3,
      updatedAt: amendAt,
      revision: 2,
      amendNote: "Added a size",
      questions: [colorQuestion, sizeQuestion],
    });
    assert.strictEqual(after.questions[2]?.threadTitle, "Archived worker");
  }).pipe(Effect.provide(layerTest)),
);

/** Takes lists until one matches. Fails after a few seconds. */
const nextMatching = (
  updates: Queue.Queue<QuestionList>,
  predicate: (list: QuestionList) => boolean,
) =>
  Queue.take(updates).pipe(
    Effect.repeat({ until: predicate }),
    Effect.timeout(Duration.seconds(5)),
  );

/** Collects the lists of a new subscription in a queue. */
const subscribeToQueue = Effect.fn("questionsTest.subscribeToQueue")(function* () {
  const questions = yield* QuestionsService.QuestionsService;
  const updates = yield* Queue.unbounded<QuestionList>();
  yield* questions.subscribe().pipe(
    Stream.runForEach((list) => Queue.offer(updates, list)),
    Effect.forkScoped,
  );
  return updates;
});

it.live("the subscription emits the list, then a new list after each change", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:subscribe");
    const run = yield* startRun(threadId, "Subscribed worker");
    const updates = yield* subscribeToQueue();
    assert.deepEqual(yield* Queue.take(updates), { questions: [] });

    // Record, amend, then answer.
    yield* recordQuestion(threadId, run.id, "request:subscribe");
    const recorded = yield* nextMatching(updates, (list) => list.questions.length === 1);
    assert.deepEqual(idsOf(recorded), ["request:subscribe"]);
    assert.strictEqual(recorded.questions[0]?.revision, 1);
    yield* dispatch({
      type: "user_input.amend",
      commandId: CommandId.make("amend:subscribe"),
      threadId,
      requestId: RuntimeRequestId.make("request:subscribe"),
      questions: [colorQuestion, sizeQuestion],
      note: "Added a size",
    });
    const amended = yield* nextMatching(updates, (list) => list.questions[0]?.revision === 2);
    assert.deepInclude(amended.questions[0], {
      requestId: RuntimeRequestId.make("request:subscribe"),
      revision: 2,
      amendNote: "Added a size",
      questions: [colorQuestion, sizeQuestion],
    });
    yield* dispatch({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer:subscribe"),
      threadId,
      requestId: RuntimeRequestId.make("request:subscribe"),
      answers: { color: "Blue", size: "Small" },
      expectedRevision: 2,
    });
    assert.deepEqual(yield* nextMatching(updates, (list) => list.questions.length === 0), {
      questions: [],
    });

    // Record, then withdraw.
    yield* recordQuestion(threadId, run.id, "request:subscribe-withdraw");
    yield* nextMatching(updates, (list) => list.questions.length === 1);
    yield* dispatch({
      type: "user_input.withdraw",
      commandId: CommandId.make("withdraw:subscribe"),
      threadId,
      requestId: RuntimeRequestId.make("request:subscribe-withdraw"),
      note: "Found it",
    });
    assert.deepEqual(yield* nextMatching(updates, (list) => list.questions.length === 0), {
      questions: [],
    });

    // Record, archive, then unarchive.
    yield* recordQuestion(threadId, run.id, "request:subscribe-archive");
    yield* nextMatching(updates, (list) => list.questions.length === 1);
    yield* dispatch({
      type: "thread.archive",
      commandId: CommandId.make("archive:subscribe"),
      threadId,
    });
    assert.deepEqual(yield* nextMatching(updates, (list) => list.questions.length === 0), {
      questions: [],
    });
    yield* dispatch({
      type: "thread.unarchive",
      commandId: CommandId.make("unarchive:subscribe"),
      threadId,
    });
    const unarchived = yield* nextMatching(updates, (list) => list.questions.length === 1);
    assert.deepEqual(idsOf(unarchived), ["request:subscribe-archive"]);
  }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.live("a change before the event reader starts still reaches a subscriber", () =>
  Effect.gen(function* () {
    // Park the event reader of the service until the test opens the gate. The
    // orchestrator is built first and is not parked.
    const gate = yield* Deferred.make<void>();
    const layerParked = QuestionsService.layer.pipe(
      Layer.provide(Layer.succeed(ServerActivation, Deferred.await(gate))),
      Layer.provideMerge(layerOrchestrator),
    );
    yield* Effect.gen(function* () {
      const threadId = ThreadId.make("thread:subscribe-race");
      const run = yield* startRun(threadId, "Early worker");
      const updates = yield* subscribeToQueue();
      // The first list is read while the reader has not started.
      assert.deepEqual(yield* Queue.take(updates), { questions: [] });
      yield* recordQuestion(threadId, run.id, "request:race");
      yield* Deferred.succeed(gate, undefined);
      // A reader that starts at the sequence it sees when it starts would miss
      // the record, and no list would arrive.
      const recorded = yield* nextMatching(updates, (list) => list.questions.length === 1);
      assert.deepEqual(idsOf(recorded), ["request:race"]);
    }).pipe(Effect.provide(layerParked), Effect.scoped);
  }),
);

it("signals only for question, archive, delete and thread metadata events", () => {
  const event = (type: string, payload: object) =>
    ({ type, payload }) as unknown as Parameters<typeof QuestionsService.changesQuestionList>[0];
  assert.isTrue(
    QuestionsService.changesQuestionList(event("runtime-request.updated", { kind: "user_input" })),
  );
  assert.isFalse(
    QuestionsService.changesQuestionList(event("runtime-request.updated", { kind: "command" })),
  );
  assert.isTrue(
    QuestionsService.changesQuestionList(
      event("turn-item.updated", { type: "user_input_request" }),
    ),
  );
  assert.isFalse(
    QuestionsService.changesQuestionList(event("turn-item.updated", { type: "assistant_message" })),
  );
  for (const type of [
    "thread.archived",
    "thread.unarchived",
    "thread.deleted",
    "thread.metadata-updated",
  ]) {
    assert.isTrue(QuestionsService.changesQuestionList(event(type, {})), type);
  }
  assert.isFalse(QuestionsService.changesQuestionList(event("thread.pinned", {})));
});
