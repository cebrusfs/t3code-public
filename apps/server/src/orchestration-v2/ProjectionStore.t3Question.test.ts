import { assert, it } from "@effect/vitest";
import { CommandId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import { layerTest, recordQuestion, seedProviderQuestion, startRun } from "../questions/testkit.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/** The shell from the SQL read and from the full projection. Both must agree. */
const shellsOf = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const fromSql = yield* store.getThreadShell(threadId);
    const fromProjection = ProjectionStore.threadShellFromProjection(
      yield* orchestrator.getThreadProjection(threadId),
    );
    assert.isNotNull(fromSql);
    return [fromSql!, fromProjection] as const;
  });

it.effect("a pending t3_question does not become the shell request but counts as open", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:shell-t3-question");
    const run = yield* startRun(threadId, "Asks without blocking");
    yield* recordQuestion(threadId, run.id, "request:shell-t3");

    for (const shell of yield* shellsOf(threadId)) {
      assert.isNull(shell.pendingRuntimeRequest);
      assert.strictEqual(shell.openQuestionCount, 1);
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a Codex async question still becomes the shell request", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:shell-codex");
    const run = yield* startRun(threadId, "Codex asks");
    const now = yield* DateTime.now;
    yield* seedProviderQuestion(threadId, run, "request:shell-codex", "message");

    for (const shell of yield* shellsOf(threadId)) {
      assert.deepEqual(shell.pendingRuntimeRequest, {
        id: RuntimeRequestId.make("request:shell-codex"),
        kind: "user_input",
        createdAt: now,
        blocking: false,
      });
      // Control: no t3_question question, so the server sends no count.
      assert.isUndefined(shell.openQuestionCount);
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("with both, the Codex question is the shell request and the t3_question is counted", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:shell-both");
    const run = yield* startRun(threadId, "Both ask");
    const codexAt = yield* DateTime.now;
    yield* seedProviderQuestion(threadId, run, "request:shell-both-codex", "message");
    // The newer question wins the shell today; the t3_question must not, even when newer.
    yield* TestClock.adjust("1 minute");
    yield* recordQuestion(threadId, run.id, "request:shell-both-t3");

    for (const shell of yield* shellsOf(threadId)) {
      assert.deepEqual(shell.pendingRuntimeRequest, {
        id: RuntimeRequestId.make("request:shell-both-codex"),
        kind: "user_input",
        createdAt: codexAt,
        blocking: false,
      });
      assert.strictEqual(shell.openQuestionCount, 1);
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("counts each open t3_question and drops the count when none is open", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:shell-two-questions");
    const run = yield* startRun(threadId, "Asks twice");
    yield* recordQuestion(threadId, run.id, "request:shell-first");
    yield* recordQuestion(threadId, run.id, "request:shell-second");
    for (const shell of yield* shellsOf(threadId)) {
      assert.isNull(shell.pendingRuntimeRequest);
      assert.strictEqual(shell.openQuestionCount, 2);
    }

    yield* orchestrator.dispatch({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer:shell-first"),
      threadId,
      requestId: RuntimeRequestId.make("request:shell-first"),
      answers: { color: "Red" },
    });
    for (const shell of yield* shellsOf(threadId)) {
      assert.strictEqual(shell.openQuestionCount, 1);
    }
    yield* orchestrator.dispatch({
      type: "user_input.withdraw",
      commandId: CommandId.make("withdraw:shell-second"),
      threadId,
      requestId: RuntimeRequestId.make("request:shell-second"),
    });
    for (const shell of yield* shellsOf(threadId)) {
      assert.isNull(shell.pendingRuntimeRequest);
      assert.notProperty(shell, "openQuestionCount");
    }
  }).pipe(Effect.provide(layerTest)),
);
