import {
  type AuthSessionId,
  type EnvironmentId,
  isListedThreadLineage,
  type ThreadId,
  WebPushError,
  WebPushLabels,
  WebPushMessage,
  type WebPushRegisterInput,
  type WebPushUnregisterInput,
} from "@t3tools/contracts";
import { projectThreadAwarenessV2 } from "@t3tools/shared/agentAwareness";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { makeForegroundWorkTracker } from "../orchestration-v2/foregroundWork.ts";
import type { AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import {
  makeAgentAwarenessPublishWorker,
  shouldPublishAgentAwarenessEvent,
  snoozedCompletion,
  waitingUser,
} from "../relay/AgentAwarenessRelay.ts";
import { forkParked } from "../serverActivation.ts";
import {
  isPushServiceEndpoint,
  nextThreadAlert,
  type ThreadAlertMemory,
  type WebPushAlertKind,
} from "./webPushAlerts.ts";
import {
  encryptPushPayload,
  generateVapidKeys,
  pushTag,
  vapidAuthorization,
  type VapidKeys,
} from "./webPushCrypto.ts";

const VAPID_SECRET = "web-push-vapid-keys";
const SUBSCRIPTIONS_SECRET = "web-push-subscriptions";
const VAPID_SUBJECT = "https://t3.codes";
// A run can end moments before a queued follow-up starts it again.
const COMPLETION_CONFIRM_DELAY = "5 seconds";
const MAX_TITLE_LENGTH = 200;
// Each browser registers one endpoint, so this bounds what a client can make the server store.
const MAX_SUBSCRIPTIONS = 32;

const VapidKeysSchema = Schema.Struct({ publicKey: Schema.String, privateKey: Schema.String });
const StoredSubscription = Schema.Struct({
  endpoint: Schema.String,
  keys: Schema.Struct({ p256dh: Schema.String, auth: Schema.String }),
  labels: WebPushLabels,
  sessionId: Schema.String,
});
type StoredSubscription = typeof StoredSubscription.Type;
const StoredSubscriptions = Schema.Array(StoredSubscription);
const decodeVapidKeys = Schema.decodeUnknownOption(Schema.fromJsonString(VapidKeysSchema));
const encodeMessage = Schema.encodeEffect(Schema.fromJsonString(WebPushMessage));
const decodeSubscriptions = Schema.decodeUnknownOption(Schema.fromJsonString(StoredSubscriptions));

export class WebPushNotifications extends Context.Service<
  WebPushNotifications,
  {
    readonly getPublicKey: Effect.Effect<{ readonly publicKey: string }, WebPushError>;
    readonly register: (
      input: WebPushRegisterInput,
      sessionId: AuthSessionId,
    ) => Effect.Effect<void, WebPushError>;
    readonly unregister: (input: WebPushUnregisterInput) => Effect.Effect<void, WebPushError>;
    /** Completes once every queued thread has been checked. */
    readonly drain: Effect.Effect<void>;
  }
>()("t3/webPush/WebPushNotifications") {}

function threadPath(environmentId: EnvironmentId, threadId: ThreadId): string {
  return `/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`;
}

/** Names background work that only the user can finish, which has no request of its own. */
function backgroundWaitId(thread: AgentAwarenessThread): string | null {
  const marks = (thread.pendingBackgroundTasks ?? [])
    .filter((task) => task.needsUserAction === true)
    .map((task) => `${task.needsUserActionAt ?? ""} ${task.taskId}`);
  return marks.toSorted().at(-1) ?? null;
}

const storeError = (detail: string) => (cause: unknown) =>
  new WebPushError({ detail: `${detail}: ${String(cause)}` });

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const sessions = yield* SessionStore.SessionStore;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const httpClient = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const storeLock = yield* Semaphore.make(1);
  const scope = yield* Effect.scope;

  // Only this service writes these values, so one that does not decode is damaged, not absent.
  const readStored = <A>(name: string, decode: (json: string) => Option.Option<A>) =>
    secrets.get(name).pipe(
      Effect.mapError(storeError("Could not read push settings")),
      Effect.flatMap((bytes): Effect.Effect<Option.Option<A>, WebPushError> => {
        if (Option.isNone(bytes)) return Effect.succeedNone;
        const value = decode(new TextDecoder().decode(bytes.value));
        return Option.isSome(value)
          ? Effect.succeed(value)
          : Effect.fail(new WebPushError({ detail: `The stored ${name} value is damaged.` }));
      }),
    );
  const writeJson = (name: string, value: unknown) =>
    secrets
      .set(name, new TextEncoder().encode(JSON.stringify(value)))
      .pipe(Effect.mapError(storeError("Could not save push settings")));

  const vapidKeys: Effect.Effect<VapidKeys, WebPushError> = storeLock.withPermit(
    Effect.gen(function* () {
      const stored = yield* readStored(VAPID_SECRET, decodeVapidKeys);
      if (Option.isSome(stored)) return stored.value;
      const keys = generateVapidKeys();
      yield* writeJson(VAPID_SECRET, keys);
      return keys;
    }),
  );

  let subscriptionsCache: ReadonlyArray<StoredSubscription> | undefined;
  const readSubscriptions = Effect.suspend(() =>
    subscriptionsCache !== undefined
      ? Effect.succeed(subscriptionsCache)
      : readStored(SUBSCRIPTIONS_SECRET, decodeSubscriptions).pipe(
          Effect.map((stored) => {
            subscriptionsCache = Option.getOrElse(stored, () => []);
            return subscriptionsCache;
          }),
        ),
  );
  const updateSubscriptions = (
    update: (current: ReadonlyArray<StoredSubscription>) => ReadonlyArray<StoredSubscription>,
  ) =>
    storeLock.withPermit(
      Effect.gen(function* () {
        const current = yield* readSubscriptions;
        const next = update(current);
        if (next === current) return current;
        yield* writeJson(SUBSCRIPTIONS_SECRET, next);
        subscriptionsCache = next;
        return current;
      }),
    );
  const removeEndpoints = (endpoints: ReadonlySet<string>) =>
    endpoints.size === 0
      ? Effect.void
      : updateSubscriptions((current) =>
          current.some((entry) => endpoints.has(entry.endpoint))
            ? current.filter((entry) => !endpoints.has(entry.endpoint))
            : current,
        );

  const sendOne = Effect.fnUntraced(function* (
    keys: VapidKeys,
    subscription: StoredSubscription,
    message: WebPushMessage,
  ) {
    const plaintext = yield* encodeMessage(message);
    const nowMs = yield* Clock.currentTimeMillis;
    const body = encryptPushPayload({
      subscription: subscription.keys,
      plaintext: new TextEncoder().encode(plaintext),
    });
    const request = HttpClientRequest.post(subscription.endpoint).pipe(
      HttpClientRequest.setHeaders({
        authorization: vapidAuthorization({
          keys,
          endpoint: subscription.endpoint,
          subject: VAPID_SUBJECT,
          nowMs,
        }),
        "content-encoding": "aes128gcm",
        ttl: String(24 * 60 * 60),
        urgency: "high",
        topic: message.tag,
      }),
      HttpClientRequest.bodyUint8Array(body, "application/octet-stream"),
    );
    return yield* httpClient.execute(request).pipe(
      Effect.timeout("10 seconds"),
      Effect.as("sent" as const),
      Effect.catch((error) => {
        const status =
          "response" in error && error.response !== undefined ? error.response.status : null;
        // The browser dropped the subscription; the push service will never accept it again.
        if (status === 404 || status === 410) return Effect.succeed("gone" as const);
        return Effect.logWarning("web push delivery failed", { status, error: String(error) }).pipe(
          Effect.as("failed" as const),
        );
      }),
    );
  });

  const sendToAll = Effect.fn("WebPushNotifications.send")(function* (
    environmentId: EnvironmentId,
    thread: AgentAwarenessThread,
    kind: WebPushAlertKind,
  ) {
    const subscriptions = yield* readSubscriptions;
    if (subscriptions.length === 0) return;
    // A revoked device must stop seeing thread titles, even though its subscription remains.
    const activeSessions = new Set(
      (yield* sessions.listActive()).map((session) => String(session.sessionId)),
    );
    const keys = yield* vapidKeys;
    const results = yield* Effect.forEach(
      subscriptions,
      (subscription) => {
        if (!activeSessions.has(subscription.sessionId)) return Effect.succeed("gone" as const);
        return sendOne(keys, subscription, {
          title: subscription.labels[kind],
          body: thread.title.slice(0, MAX_TITLE_LENGTH),
          tag: pushTag(`${environmentId}:${thread.id}`),
          path: threadPath(environmentId, thread.id),
        });
      },
      { concurrency: 4 },
    );
    yield* removeEndpoints(
      new Set(subscriptions.filter((_, index) => results[index] === "gone").map((s) => s.endpoint)),
    );
  });

  const readThread = (threadId: ThreadId) =>
    threads
      .getAgentAwarenessSnapshot(threadId)
      .pipe(Effect.map((snapshot) => snapshot.threads[0] ?? null));

  const findTopLevelThread = Effect.fnUntraced(function* (child: AgentAwarenessThread) {
    const seen = new Set<ThreadId>([child.id]);
    let current: AgentAwarenessThread | null = child;
    while (
      current !== null &&
      (current.lineage.relationshipToParent === "subagent" || current.lineage.sideChat === true)
    ) {
      const parentId: ThreadId | null = current.lineage.parentThreadId;
      if (parentId === null || seen.has(parentId)) return null;
      seen.add(parentId);
      current = yield* readThread(parentId);
    }
    return current;
  });

  /** Ignores settlement, so a thread settled as it finishes still announces it. */
  const observe = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    thread: AgentAwarenessThread,
  ) {
    const project = yield* projects.getById(thread.projectId);
    if (Option.isNone(project)) return null;
    const state = projectThreadAwarenessV2({
      environmentId,
      project: project.value,
      thread: { ...thread, settledOverride: null },
    });
    return {
      phase: state === null || snoozedCompletion(thread, state) ? null : state.phase,
      requestId: thread.pendingRuntimeRequest?.id ?? backgroundWaitId(thread),
      runKey: `${thread.latestRunId ?? ""}:${thread.latestRunCompletedAt == null ? "" : DateTime.formatIso(thread.latestRunCompletedAt)}`,
    };
  });

  const memories = new Map<ThreadId, ThreadAlertMemory>();
  // The request each waiting delegated child last announced.
  const childRequests = new Map<ThreadId, string>();

  const confirmCompletion = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    threadId: ThreadId,
    terminalKey: string | null,
  ) {
    yield* Effect.sleep(COMPLETION_CONFIRM_DELAY);
    const thread = yield* readThread(threadId);
    if (thread === null || thread.archivedAt !== null) return;
    const observation = yield* observe(environmentId, thread);
    if (
      observation?.phase !== "completed" ||
      `completed:${observation.runKey}` !== terminalKey ||
      memories.get(threadId)?.terminalKey !== terminalKey
    ) {
      return;
    }
    yield* sendToAll(environmentId, thread, "completed");
  });

  const processThread = Effect.fnUntraced(function* (threadId: ThreadId) {
    const environmentId = yield* serverEnvironment.getEnvironmentId;
    const thread = yield* readThread(threadId);
    if (thread === null || thread.archivedAt !== null) {
      memories.delete(threadId);
      childRequests.delete(threadId);
      return;
    }
    if (!isListedThreadLineage(thread.lineage)) {
      // A delegated child asks through its top-level thread, as the in-app alerts do.
      const wait = waitingUser(thread);
      if (wait === null) {
        childRequests.delete(threadId);
        return;
      }
      if (childRequests.get(threadId) === wait.id) return;
      childRequests.set(threadId, wait.id);
      const parent = yield* findTopLevelThread(thread);
      if (parent === null) return;
      yield* sendToAll(environmentId, parent, wait.waitsForInput ? "input" : "approval");
      return;
    }
    const observation = yield* observe(environmentId, thread);
    if (observation === null) return;
    const step = nextThreadAlert(memories.get(threadId), observation);
    memories.set(threadId, step.memory);
    if (step.alert === null) return;
    if (step.alert === "completed") {
      yield* Effect.forkIn(
        confirmCompletion(environmentId, threadId, step.memory.terminalKey),
        scope,
      );
      return;
    }
    yield* sendToAll(environmentId, thread, step.alert);
  });

  const worker = yield* makeAgentAwarenessPublishWorker((threadId: ThreadId) =>
    processThread(threadId).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("web push alert check failed", { threadId, cause: String(cause) }),
      ),
    ),
  );

  // Threads that are already running need a baseline, or their completion would look like a replay.
  const seedMemories = Effect.gen(function* () {
    memories.clear();
    childRequests.clear();
    const environmentId = yield* serverEnvironment.getEnvironmentId;
    const snapshot = yield* threads.getAgentAwarenessSnapshot();
    yield* Effect.forEach(
      snapshot.threads.filter((thread) => isListedThreadLineage(thread.lineage)),
      (thread) =>
        observe(environmentId, thread).pipe(
          Effect.map((observation) => {
            if (observation !== null && !memories.has(thread.id)) {
              memories.set(thread.id, nextThreadAlert(undefined, observation).memory);
            }
          }),
        ),
      { discard: true },
    );
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("web push baseline failed", { cause: String(cause) }),
    ),
  );

  // Without a subscription nothing can be sent, so events are not read at all.
  const hasSubscriptions = readSubscriptions.pipe(
    Effect.map((subscriptions) => subscriptions.length > 0),
    Effect.orElseSucceed(() => false),
  );

  yield* forkParked(
    Effect.gen(function* () {
      if (yield* hasSubscriptions) yield* seedMemories;
      const isForegroundItem = makeForegroundWorkTracker();
      yield* Stream.runForEach(threads.streamDomainEvents, (event) =>
        Effect.gen(function* () {
          const foreground = isForegroundItem(event);
          if (!shouldPublishAgentAwarenessEvent(event, foreground) || !(yield* hasSubscriptions))
            return;
          yield* worker.enqueue(event.threadId);
        }),
      );
    }),
  );

  return WebPushNotifications.of({
    getPublicKey: vapidKeys.pipe(Effect.map((keys) => ({ publicKey: keys.publicKey }))),
    register: Effect.fn("WebPushNotifications.register")(function* (input, sessionId) {
      if (!isPushServiceEndpoint(input.endpoint)) {
        const host = URL.parse(input.endpoint)?.host ?? "an invalid URL";
        yield* Effect.logWarning("web push registration refused", { host });
        return yield* new WebPushError({ detail: `The push service at ${host} is not supported.` });
      }
      const previous = yield* updateSubscriptions((current) =>
        [
          ...current.filter((entry) => entry.endpoint !== input.endpoint),
          { ...input, sessionId },
        ].slice(-MAX_SUBSCRIPTIONS),
      );
      // Thread states were not followed while nobody listened, so take a fresh baseline.
      if (previous.length === 0) yield* Effect.forkIn(seedMemories, scope);
    }),
    unregister: Effect.fn("WebPushNotifications.unregister")(function* (input) {
      yield* removeEndpoints(new Set([input.endpoint]));
    }),
    drain: worker.drain,
  });
});

export const layer = Layer.effect(WebPushNotifications, make).pipe(
  Layer.provide(FetchHttpClient.layer),
);
