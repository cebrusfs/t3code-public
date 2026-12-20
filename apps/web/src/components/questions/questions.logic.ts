import type {
  PendingUserInputDraftAnswer,
  PendingUserInputQuestion,
} from "@t3tools/client-runtime/state/pending-user-input";
import type { ThreadPendingUserInput } from "@t3tools/client-runtime/state/thread-requests";
import type {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  QuestionList,
  QuestionListItem,
  ThreadId,
} from "@t3tools/contracts";
import type { ClientSettings } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";

/** One environment's live list, as the cross-environment atom gives it. */
export interface QuestionSource {
  readonly environmentId: EnvironmentId;
  readonly result: AsyncResult.AsyncResult<QuestionList, unknown>;
}

/** The open questions of one thread, oldest first. */
export interface QuestionThreadGroup {
  /** Unique across environments. */
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly threadTitle: string;
  readonly projectId: ProjectId;
  readonly projectTitle: string | null;
  readonly providerInstanceId: ProviderInstanceId;
  readonly model: string;
  /** Epoch milliseconds of the oldest question in the group. */
  readonly oldestAt: number;
  readonly questions: ReadonlyArray<QuestionListItem>;
}

function loadedQuestions(result: QuestionSource["result"]): ReadonlyArray<QuestionListItem> {
  return AsyncResult.getOrElse(result, () => null)?.questions ?? [];
}

/**
 * Groups the open questions of all environments by thread. Groups come oldest question first,
 * and the questions in a group come oldest first. An environment that failed or has not loaded
 * adds nothing.
 */
export function groupOpenQuestions(
  sources: ReadonlyArray<QuestionSource>,
): ReadonlyArray<QuestionThreadGroup> {
  const groups = new Map<
    string,
    { readonly group: Omit<QuestionThreadGroup, "questions">; items: QuestionListItem[] }
  >();
  for (const { environmentId, result } of sources) {
    for (const item of loadedQuestions(result)) {
      const key = JSON.stringify([environmentId, item.threadId]);
      const createdAt = DateTime.toEpochMillis(item.createdAt);
      const existing = groups.get(key);
      if (existing === undefined) {
        groups.set(key, {
          group: {
            key,
            environmentId,
            threadId: item.threadId,
            threadTitle: item.threadTitle,
            projectId: item.projectId,
            projectTitle: item.projectTitle,
            providerInstanceId: item.providerInstanceId,
            model: item.model,
            oldestAt: createdAt,
          },
          items: [item],
        });
        continue;
      }
      existing.items.push(item);
    }
  }
  return [...groups.values()]
    .map(({ group, items }) => {
      const questions = items.toSorted(compareQuestions);
      return {
        ...group,
        oldestAt: DateTime.toEpochMillis(questions[0]!.createdAt),
        questions,
      };
    })
    .toSorted((left, right) => left.oldestAt - right.oldestAt || left.key.localeCompare(right.key));
}

function compareQuestions(left: QuestionListItem, right: QuestionListItem): number {
  return (
    DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt) ||
    left.requestId.localeCompare(right.requestId)
  );
}

/** The card's view of a listed question. Every listed question is a message-mode question. */
export function questionCardPrompt(item: QuestionListItem): ThreadPendingUserInput {
  return {
    requestId: item.requestId,
    createdAt: DateTime.formatIso(item.createdAt),
    questions: item.questions.map((question) => ({
      ...question,
      allowOptionNotes: item.origin === "t3_question",
      multiSelect: question.multiSelect ?? false,
    })),
    responseCapability: "message",
    responseMode: "message",
    dismissible: true,
    revision: item.revision,
  };
}

function hasDraftContent(draft: PendingUserInputDraftAnswer | undefined): boolean {
  return (
    (draft?.customAnswer?.trim().length ?? 0) > 0 || (draft?.selectedOptionValues?.length ?? 0) > 0
  );
}

/** True if the user picked an option or typed an answer for any question. */
export function hasQuestionDraft(drafts: Record<string, PendingUserInputDraftAnswer>): boolean {
  return Object.values(drafts).some(hasDraftContent);
}

/**
 * Fits a draft to an amended question. A selection stays only if an option with that value
 * still exists, and a single-select question keeps at most one. Typed text stays. The draft of
 * a question that the amend removed goes.
 */
export function pruneDraftForRevision(
  questions: ReadonlyArray<PendingUserInputQuestion>,
  drafts: Record<string, PendingUserInputDraftAnswer>,
): Record<string, PendingUserInputDraftAnswer> {
  const entries: Array<[string, PendingUserInputDraftAnswer]> = [];
  for (const question of questions) {
    if (!Object.hasOwn(drafts, question.id)) continue;
    const draft = drafts[question.id]!;
    const offered = new Set(question.options.map((option) => option.value ?? option.label));
    const offeredSelected = (draft.selectedOptionValues ?? []).filter((value) =>
      offered.has(value),
    );
    const selected = question.multiSelect ? offeredSelected : offeredSelected.slice(0, 1);
    const next: PendingUserInputDraftAnswer = {
      ...(draft.customAnswer === undefined ? {} : { customAnswer: draft.customAnswer }),
      ...(selected.length === 0 ? {} : { selectedOptionValues: selected }),
    };
    if (hasDraftContent(next)) entries.push([question.id, next]);
  }
  return Object.fromEntries(entries);
}

/** The server error text when an answer names an old revision. */
export function isQuestionUpdatedError(message: string | null): boolean {
  return message !== null && /question was updated/i.test(message);
}

/**
 * Finds the `t3_question` questions to announce, each request id once. An environment's first
 * list, an amend (same id) and a question that comes back stay quiet. A provider question is
 * left out: the thread's "Input needed" notification already covers it.
 */
export function createQuestionAnnouncer() {
  const seenByEnvironment = new Map<EnvironmentId, Set<string>>();
  return {
    observe(
      environmentId: EnvironmentId,
      questions: ReadonlyArray<QuestionListItem>,
    ): ReadonlyArray<QuestionListItem> {
      const seen = seenByEnvironment.get(environmentId);
      if (seen === undefined) {
        seenByEnvironment.set(environmentId, new Set(questions.map((item) => item.requestId)));
        return [];
      }
      const added = questions.filter((item) => !seen.has(item.requestId));
      for (const item of added) seen.add(item.requestId);
      return added.filter((item) => item.origin === "t3_question");
    },
    /** Forgets the environments not in `environmentIds`, so a removed one starts over. */
    retain(environmentIds: ReadonlySet<EnvironmentId>) {
      for (const environmentId of seenByEnvironment.keys()) {
        if (!environmentIds.has(environmentId)) seenByEnvironment.delete(environmentId);
      }
    },
  };
}

/**
 * One notification for the questions that arrive in one list update (D-15: an ask of N
 * questions records N requests together). The body holds the agent's and the user's own text:
 * the thread title and the header for one question, the thread title and all headers for
 * several questions of one thread, else the thread titles. Null when nothing is new.
 */
export function questionAnnouncement(items: ReadonlyArray<QuestionListItem>): {
  readonly count: number;
  readonly body: string;
  readonly tag: string;
} | null {
  const first = items[0];
  if (first === undefined) return null;
  const headers = items.flatMap((item) => item.questions.map((question) => question.header));
  const threadTitles = [...new Set(items.map((item) => item.threadTitle))];
  const body =
    threadTitles.length > 1
      ? threadTitles.join(", ")
      : headers.length === 0
        ? first.threadTitle
        : `${first.threadTitle}: ${headers.join(", ")}`;
  return { count: items.length, body, tag: `question:${first.requestId}` };
}

/**
 * How long new questions wait for the rest of their ask. The server records the questions of
 * one ask one after another, so they can reach the client in several list updates.
 */
const QUESTION_ANNOUNCE_DELAY_MS = 500;

/**
 * Collects the new questions of an environment for `delayMs` after the first one, then presents
 * them together. The window does not grow, so a stream of questions cannot hold one back. The
 * caller checks at present time which of them are still open.
 */
export function createQuestionBatcher(
  present: (environmentId: EnvironmentId, items: ReadonlyArray<QuestionListItem>) => void,
  delayMs = QUESTION_ANNOUNCE_DELAY_MS,
) {
  const pending = new Map<
    EnvironmentId,
    { readonly items: Array<QuestionListItem>; readonly timer: ReturnType<typeof setTimeout> }
  >();
  return {
    add(environmentId: EnvironmentId, items: ReadonlyArray<QuestionListItem>) {
      if (items.length === 0) return;
      const batch = pending.get(environmentId);
      if (batch !== undefined) {
        batch.items.push(...items);
        return;
      }
      const collected = [...items];
      const timer = setTimeout(() => {
        pending.delete(environmentId);
        present(environmentId, collected);
      }, delayMs);
      pending.set(environmentId, { items: collected, timer });
    },
    /** Drops the pending questions of environments not in `environmentIds`. */
    retain(environmentIds: ReadonlySet<EnvironmentId>) {
      for (const [environmentId, { timer }] of pending) {
        if (environmentIds.has(environmentId)) continue;
        clearTimeout(timer);
        pending.delete(environmentId);
      }
    },
    dispose() {
      for (const { timer } of pending.values()) clearTimeout(timer);
      pending.clear();
    },
  };
}

/** How to tell the user about new questions, from the settings and where the user is. */
export function questionNotificationPresentation(input: {
  readonly mode: ClientSettings["notificationMode"];
  readonly inAppNotificationsEnabled: boolean;
  /** The window is visible and has focus. */
  readonly looking: boolean;
  /** The Questions page is open, so the list itself shows the new question. */
  readonly onQuestionsPage: boolean;
  /** The browser lets the app show desktop notifications. */
  readonly desktopPermitted: boolean;
}): { readonly sound: boolean; readonly show: "toast" | "desktop" | null } {
  const sound = input.mode === "sound" || input.mode === "notifications-and-sound";
  if (input.looking) {
    return {
      sound,
      show: input.inAppNotificationsEnabled && !input.onQuestionsPage ? "toast" : null,
    };
  }
  const desktop =
    (input.mode === "notifications" || input.mode === "notifications-and-sound") &&
    input.desktopPermitted;
  return { sound, show: desktop ? "desktop" : null };
}
