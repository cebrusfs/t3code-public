// `startQuestionNotifications` with a real atom registry: the questions stream of each connected
// environment, the hidden-thread filter, the batch window and the click that opens the page.
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
  type QuestionList,
  type QuestionListItem,
} from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { fakeTimers, stubGlobal } from "../../../test/render";

const state = vi.hoisted(() => ({
  sound: vi.fn(),
  toast: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: state.toast as never } };
});
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  getClientSettings: (() => ({
    notificationMode: "notifications-and-sound",
    inAppNotificationsEnabled: true,
  })) as never,
}));
vi.mock(import("../../threadNotifications"), async (original) => ({
  ...(await original()),
  playNotificationSound: state.sound as never,
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      questionsLive: ((key: { readonly environmentId: string }) =>
        questionsAtom(key.environmentId)) as never,
    },
  };
});
vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      // Read lazily: the factory runs before this module's own bindings exist.
      get hiddenThreadKeysAtom() {
        return hiddenAtom as never;
      },
    },
  };
});
vi.mock(import("../../state/presentation"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentSummaries: {
      ...actual.environmentSummaries,
      get connectedEnvironmentIdsAtom() {
        return environmentIdsAtom as never;
      },
      get environmentIdsAtom() {
        return environmentIdsAtom as never;
      },
    },
  };
});

import { startQuestionNotifications } from "./QuestionNotificationCoordinator";

// Kept alive, so a value set while nothing reads the atom stays, as in the app.
const questionsAtom = Atom.family((_environmentId: string) =>
  Atom.make<AsyncResult.AsyncResult<QuestionList, unknown>>(AsyncResult.initial()).pipe(
    Atom.keepAlive,
  ),
);
const hiddenAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(Atom.keepAlive);
const environmentIdsAtom = Atom.make<ReadonlyArray<EnvironmentId>>([]).pipe(Atom.keepAlive);

class TestNotification extends EventTarget {
  static permission = "granted";
  static sent: TestNotification[] = [];
  close = vi.fn();
  constructor(
    readonly title: string,
    readonly options: NotificationOptions,
  ) {
    super();
    TestNotification.sent.push(this);
  }
}

const laptop = EnvironmentId.make("laptop");

function question(requestId: string, threadId: string): QuestionListItem {
  return {
    requestId: RuntimeRequestId.make(requestId),
    threadId: ThreadId.make(threadId),
    threadTitle: `Thread ${threadId}`,
    projectId: ProjectId.make("project"),
    projectTitle: "Project",
    providerInstanceId: ProviderInstanceId.make("claude"),
    model: "claude-opus-5-5",
    createdAt: DateTime.makeUnsafe(Date.UTC(2026, 11, 3, 0, 0)),
    updatedAt: DateTime.makeUnsafe(Date.UTC(2026, 11, 3, 0, 0)),
    origin: "t3_question",
    revision: 1,
    questions: [
      {
        id: "question-1",
        header: `Header ${requestId}`,
        question: "Which one?",
        options: [
          { label: "A", description: "First" },
          { label: "B", description: "Second" },
        ],
      },
    ],
    responseMode: "message",
  };
}

it("announces new questions of visible threads once and opens the Questions page on click", async () => {
  using _timers = fakeTimers();
  using _notification = stubGlobal("Notification", TestNotification);
  using _focus = vi.spyOn(window, "focus").mockImplementation(() => undefined);
  using _hasFocus = vi.spyOn(document, "hasFocus").mockImplementation(() => false);
  TestNotification.sent = [];
  vi.clearAllMocks();
  const registry = AtomRegistry.make();
  const router = {
    state: { location: { pathname: "/" } },
    navigate: state.navigate,
  } as unknown as AnyRouter;
  const list = (...items: QuestionListItem[]) =>
    registry.set(questionsAtom(laptop), AsyncResult.success({ questions: items }));
  registry.set(
    hiddenAtom,
    new Set([threadKey({ environmentId: laptop, threadId: ThreadId.make("hidden") })]),
  );
  registry.set(environmentIdsAtom, [laptop]);
  const stop = startQuestionNotifications(registry, router);

  // The first list of an environment announces nothing.
  const old = question("r1", "work");
  list(old);
  await vi.advanceTimersByTimeAsync(1000);
  expect(TestNotification.sent).toEqual([]);

  // One ask of two questions arrives in two updates; a question of a hidden thread stays quiet.
  const asked = [question("r2", "work"), question("r3", "work")];
  list(old, asked[0]!);
  list(old, ...asked, question("r4", "hidden"));
  await vi.advanceTimersByTimeAsync(500);

  expect(TestNotification.sent.map((sent) => [sent.title, sent.options])).toEqual([
    [
      "2 new questions",
      { body: "Thread work: Header r2, Header r3", tag: "question:r2", silent: true },
    ],
  ]);
  expect(state.sound).toHaveBeenCalledTimes(1);
  expect(state.toast).not.toHaveBeenCalled();

  TestNotification.sent[0]!.dispatchEvent(new Event("click"));
  expect(TestNotification.sent[0]!.close).toHaveBeenCalled();
  expect(window.focus).toHaveBeenCalled();
  expect(state.navigate).toHaveBeenCalledWith({ to: "/questions" });

  // After stop, nothing more is announced.
  stop();
  list(old, ...asked, question("r5", "work"));
  await vi.advanceTimersByTimeAsync(1000);
  expect(TestNotification.sent).toHaveLength(1);
  registry.dispose();
});

it("announces nothing for a question that closed, or an environment that left, inside the window", async () => {
  using _timers = fakeTimers();
  using _notification = stubGlobal("Notification", TestNotification);
  using _hasFocus = vi.spyOn(document, "hasFocus").mockImplementation(() => false);
  TestNotification.sent = [];
  vi.clearAllMocks();
  const registry = AtomRegistry.make();
  const router = {
    state: { location: { pathname: "/" } },
    navigate: state.navigate,
  } as unknown as AnyRouter;
  const list = (...items: QuestionListItem[]) =>
    registry.set(questionsAtom(laptop), AsyncResult.success({ questions: items }));
  registry.set(hiddenAtom, new Set<string>());
  registry.set(environmentIdsAtom, [laptop]);
  const stop = startQuestionNotifications(registry, router);
  list();

  // Asked, then withdrawn or answered 200 ms later.
  list(question("r1", "work"));
  await vi.advanceTimersByTimeAsync(200);
  list();
  await vi.advanceTimersByTimeAsync(500);
  expect(TestNotification.sent).toEqual([]);
  expect(state.sound).not.toHaveBeenCalled();

  // Asked, then the environment is removed before the window ends.
  list(question("r2", "work"));
  await vi.advanceTimersByTimeAsync(200);
  registry.set(environmentIdsAtom, []);
  await vi.advanceTimersByTimeAsync(500);
  expect(TestNotification.sent).toEqual([]);
  expect(state.sound).not.toHaveBeenCalled();

  stop();
  registry.dispose();
});
