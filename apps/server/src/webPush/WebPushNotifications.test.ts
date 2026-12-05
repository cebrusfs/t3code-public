// oxlint-disable effecttsgo/node-builtin-import -- Decrypts pushes as a browser would, with raw P-256 keys.
import * as NodeCrypto from "node:crypto";

import { assert, describe, it } from "@effect/vitest";
import {
  AuthSessionId,
  type AuthClientSession,
  EnvironmentId,
  EventId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  WebPushMessage,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as WebPushNotifications from "./WebPushNotifications.ts";

const decodeMessage = Schema.decodeUnknownSync(Schema.fromJsonString(WebPushMessage));
const THREAD_ID = ThreadId.make("push-thread");
const PROJECT_ID = ProjectId.make("push-project");
const SESSION_ID = AuthSessionId.make("push-session");
const NOW = DateTime.makeUnsafe("2026-12-05T12:00:00.000Z");
const ENDPOINT = "https://fcm.googleapis.com/fcm/send/device-1";
const LABELS = {
  completed: "Thread completed",
  failed: "Thread failed",
  approval: "Approval needed",
  input: "Input needed",
};

function shell(overrides: Partial<OrchestrationV2ThreadShell> = {}): OrchestrationV2ThreadShell {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Fix the login page",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: THREAD_ID, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "running",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: RunId.make("run-1"),
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

const completed = (runId: string, completedAt: string) =>
  shell({
    status: "completed",
    latestRunId: RunId.make(runId),
    latestRunCompletedAt: DateTime.makeUnsafe(completedAt),
  });

function activeSession(sessionId: AuthSessionId): AuthClientSession {
  return {
    sessionId,
    subject: "owner",
    scopes: [],
    method: "browser-session-cookie",
    client: { deviceType: "mobile" },
    issuedAt: NOW,
    expiresAt: NOW,
    lastConnectedAt: null,
    connected: true,
    current: false,
  };
}

/** A browser's side of one subscription, which decrypts what the server sends. */
function makeBrowser() {
  const ecdh = NodeCrypto.createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = NodeCrypto.randomBytes(16);
  const decrypt = (body: Uint8Array) => {
    const bytes = Buffer.from(body);
    const salt = bytes.subarray(0, 16);
    const idLength = bytes.readUInt8(20);
    const senderKey = bytes.subarray(21, 21 + idLength);
    const hkdf = (key: Buffer, ikm: Buffer, info: string | Buffer, length: number) =>
      Buffer.from(NodeCrypto.hkdfSync("sha256", ikm, key, info, length));
    const ikm = hkdf(
      auth,
      ecdh.computeSecret(senderKey),
      Buffer.concat([Buffer.from("WebPush: info\0"), ecdh.getPublicKey(), senderKey]),
      32,
    );
    const decipher = NodeCrypto.createDecipheriv(
      "aes-128-gcm",
      hkdf(salt, ikm, "Content-Encoding: aes128gcm\0", 16),
      hkdf(salt, ikm, "Content-Encoding: nonce\0", 12),
    );
    const record = bytes.subarray(21 + idLength);
    decipher.setAuthTag(record.subarray(record.length - 16));
    const plain = Buffer.concat([decipher.update(record.subarray(0, -16)), decipher.final()]);
    return decodeMessage(plain.subarray(0, -1).toString());
  };
  return {
    keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: auth.toString("base64url") },
    decrypt,
  };
}

// The service reads only an event's type and thread; a full payload adds nothing here.
const threadEvent = (threadId: ThreadId) =>
  ({
    id: EventId.make(`event:${threadId}`),
    type: "thread.settled",
    threadId,
    occurredAt: NOW,
  }) as unknown as OrchestrationV2DomainEvent;

const makeHarness = Effect.fnUntraced(function* (
  options: { readonly sessionActive?: boolean; readonly storedVapidKeys?: string } = {},
) {
  const current = yield* Ref.make(shell());
  const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  const pulls = yield* Queue.unbounded<void>();
  const deliveries = yield* Queue.unbounded<{ readonly url: string; readonly body: Uint8Array }>();
  const secrets = new Map<string, Uint8Array>();
  if (options.storedVapidKeys !== undefined) {
    secrets.set("web-push-vapid-keys", new TextEncoder().encode(options.storedVapidKeys));
  }
  const fetch: typeof globalThis.fetch = Object.assign(
    async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
      const body = init?.body;
      Queue.offerUnsafe(deliveries, {
        url: String(input),
        body: body instanceof Uint8Array ? body : new Uint8Array(),
      });
      return new Response(null, { status: 201 });
    },
    { preconnect: () => {} },
  );

  const layer = WebPushNotifications.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(
          ServerSecretStore.ServerSecretStore,
          ServerSecretStore.ServerSecretStore.of({
            get: (name) => Effect.sync(() => Option.fromUndefinedOr(secrets.get(name))),
            set: (name, value) => Effect.sync(() => void secrets.set(name, value)),
            create: (name, value) => Effect.sync(() => void secrets.set(name, value)),
            remove: (name) => Effect.sync(() => void secrets.delete(name)),
            getOrCreateRandom: () => Effect.die("unused"),
          }),
        ),
        Layer.mock(SessionStore.SessionStore)({
          cookieName: "t3_session",
          legacyCookieName: undefined,
          listActive: () =>
            Effect.succeed(options.sessionActive === false ? [] : [activeSession(SESSION_ID)]),
        }),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(EnvironmentId.make("push-environment")),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getAgentAwarenessSnapshot: (threadId) =>
            Ref.get(current).pipe(
              Effect.map((thread) => ({
                snapshotSequence: 1,
                threads: threadId === undefined || threadId === thread.id ? [thread] : [],
              })),
            ),
          streamDomainEvents: Stream.fromEffectRepeat(
            Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
          ),
        }),
        Layer.mock(ProjectService.ProjectService)({
          getById: () =>
            Effect.succeedSome({
              id: PROJECT_ID,
              title: "Project",
              workspaceRoot: "/workspace",
              defaultModelSelection: null,
              scripts: [],
              createdAt: "2026-12-05T12:00:00.000Z",
              updatedAt: "2026-12-05T12:00:00.000Z",
              deletedAt: null,
            }),
        }),
      ),
    ),
  );
  const push = Context.get(
    yield* Layer.build(layer).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch)),
    WebPushNotifications.WebPushNotifications,
  );
  yield* Queue.take(pulls);

  const browser = makeBrowser();
  /** Sets the thread, sends its event, and waits until the service has checked it. */
  const update = Effect.fnUntraced(function* (thread: OrchestrationV2ThreadShell) {
    yield* Ref.set(current, thread);
    yield* Queue.offer(events, threadEvent(thread.id));
    yield* Queue.take(pulls);
    yield* push.drain;
  });
  const nextMessage = Queue.take(deliveries).pipe(
    Effect.map((delivery) => ({ url: delivery.url, message: browser.decrypt(delivery.body) })),
  );
  return { push, browser, update, deliveries, nextMessage, secrets };
});

const register = (
  push: WebPushNotifications.WebPushNotifications["Service"],
  keys: { readonly p256dh: string; readonly auth: string },
) => push.register({ endpoint: ENDPOINT, keys, labels: LABELS }, SESSION_ID);

describe("WebPushNotifications", () => {
  it.effect("sends an approval request to the subscribed browser", () =>
    Effect.gen(function* () {
      const { push, browser, update, nextMessage } = yield* makeHarness();
      yield* register(push, browser.keys);
      yield* update(shell());
      yield* update(
        shell({
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("request-1"),
            kind: "command",
            createdAt: NOW,
          },
        }),
      );
      const { url, message } = yield* nextMessage;
      assert.equal(url, ENDPOINT);
      assert.include(message, {
        title: "Approval needed",
        body: "Fix the login page",
        path: "/push-environment/push-thread",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("sends one alert when background work waits for the user", () =>
    Effect.gen(function* () {
      const { push, browser, update, nextMessage, deliveries } = yield* makeHarness();
      yield* register(push, browser.keys);
      yield* update(shell());
      const waiting = shell({
        pendingBackgroundTasks: [
          {
            taskId: "login-command",
            kind: "command",
            description: "Sign in",
            needsUserAction: true,
          },
        ],
      });
      yield* update(waiting);
      yield* update(waiting);
      const { message } = yield* nextMessage;
      assert.equal(message.title, "Input needed");
      assert.equal(yield* Queue.size(deliveries), 0);
    }).pipe(Effect.scoped),
  );

  it.effect("sends a completion once, after the run stays finished", () =>
    Effect.gen(function* () {
      const { push, browser, update, nextMessage, deliveries } = yield* makeHarness();
      yield* register(push, browser.keys);
      yield* update(shell());
      yield* update(completed("run-1", "2026-12-05T12:01:00.000Z"));
      // A queued follow-up starts before the confirmation, so run-1 stays quiet.
      yield* update(shell({ latestRunId: RunId.make("run-2") }));
      yield* TestClock.adjust("5 seconds");
      yield* update(completed("run-2", "2026-12-05T12:02:00.000Z"));
      yield* update(completed("run-2", "2026-12-05T12:02:00.000Z"));
      yield* TestClock.adjust("5 seconds");
      const { message } = yield* nextMessage;
      assert.equal(message.title, "Thread completed");
      assert.equal(yield* Queue.size(deliveries), 0);
    }).pipe(Effect.scoped),
  );

  it.effect("drops the subscription of a signed-out device without sending to it", () =>
    Effect.gen(function* () {
      const { push, browser, update, deliveries, secrets } = yield* makeHarness({
        sessionActive: false,
      });
      yield* register(push, browser.keys);
      yield* update(shell());
      yield* update(shell({ status: "failed", latestRunCompletedAt: NOW }));
      assert.equal(yield* Queue.size(deliveries), 0);
      const stored = new TextDecoder().decode(secrets.get("web-push-subscriptions"));
      assert.deepEqual(JSON.parse(stored), []);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps damaged keys instead of replacing every subscription's key", () =>
    Effect.gen(function* () {
      const { push, secrets } = yield* makeHarness({ storedVapidKeys: "{" });
      const error = yield* push.getPublicKey.pipe(Effect.flip);
      assert.equal(error._tag, "WebPushError");
      assert.equal(new TextDecoder().decode(secrets.get("web-push-vapid-keys")), "{");
    }).pipe(Effect.scoped),
  );

  it.effect("refuses an endpoint outside the browser push services", () =>
    Effect.gen(function* () {
      const { push, browser } = yield* makeHarness();
      const error = yield* push
        .register(
          { endpoint: "https://internal.example.com/hook", keys: browser.keys, labels: LABELS },
          SESSION_ID,
        )
        .pipe(Effect.flip);
      assert.equal(error._tag, "WebPushError");
    }).pipe(Effect.scoped),
  );
});
