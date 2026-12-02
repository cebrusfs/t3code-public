import type { EnvironmentId, ProjectId, QuestionListItem, ThreadId } from "@t3tools/contracts";

/**
 * The inbox is an ordinary thread with a fixed title, so every device finds the same inbox
 * without server state. The title is fixed text, not a translated string: other devices and
 * other languages must match it.
 */
const INBOX_TITLE_PREFIX = "問題收件匣";

const INBOX_TITLE_PATTERN = /^問題收件匣 (\d{4}-\d{2}-\d{2})(?: \(([1-9]\d*)\))?$/;

/** The thread fields that the inbox lookup reads. */
export interface InboxThreadCandidate {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly title: string;
  /** ISO time. Breaks a tie between two inboxes with the same number. */
  readonly createdAt: string;
  readonly archivedAt: string | null;
  readonly deletedAt?: string | null | undefined;
}

/** `YYYY-MM-DD` of `date` in the client's local time zone. */
export function localDateKey(date: Date): string {
  const year = String(date.getFullYear()).padStart(4, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/** The title of inbox number `suffix` of a day. The first inbox of a day has no suffix. */
export function inboxTitle(dateKey: string, suffix = 1): string {
  const base = `${INBOX_TITLE_PREFIX} ${dateKey}`;
  return suffix <= 1 ? base : `${base} (${suffix})`;
}

/** The inbox number of `title` for `dateKey`, or null if `title` is not an inbox of that day. */
function inboxSuffix(title: string, dateKey: string): number | null {
  const match = INBOX_TITLE_PATTERN.exec(title);
  if (match === null || match[1] !== dateKey) return null;
  return match[2] === undefined ? 1 : Number(match[2]);
}

function inboxesOfDay<T extends InboxThreadCandidate>(
  threads: ReadonlyArray<T>,
  environmentId: EnvironmentId,
  dateKey: string,
) {
  return threads.flatMap((thread) => {
    if (thread.environmentId !== environmentId || thread.deletedAt != null) return [];
    const suffix = inboxSuffix(thread.title, dateKey);
    return suffix === null ? [] : [{ thread, suffix }];
  });
}

/**
 * The current inbox of an environment: the thread with today's inbox title and the highest
 * number that is not archived or deleted. Two devices can create the same title at the same
 * moment; then the earliest created thread wins, then the lowest id, so every send picks the
 * same one. Null if there is none.
 */
export function findCurrentInbox<T extends InboxThreadCandidate>(
  threads: ReadonlyArray<T>,
  environmentId: EnvironmentId,
  dateKey: string,
): T | null {
  let best: { readonly thread: T; readonly suffix: number } | null = null;
  for (const entry of inboxesOfDay(threads, environmentId, dateKey)) {
    if (entry.thread.archivedAt !== null) continue;
    if (best === null || compareInboxes(entry, best) < 0) best = entry;
  }
  return best?.thread ?? null;
}

// Higher number first, then earlier creation, then lower id.
function compareInboxes(
  left: { readonly thread: InboxThreadCandidate; readonly suffix: number },
  right: { readonly thread: InboxThreadCandidate; readonly suffix: number },
): number {
  return (
    right.suffix - left.suffix ||
    left.thread.createdAt.localeCompare(right.thread.createdAt) ||
    left.thread.id.localeCompare(right.thread.id)
  );
}

/**
 * The title of the next inbox of a day, one above the highest number in `threads`. The client
 * thread list has no archived threads, so a new inbox can repeat the title of an archived one.
 */
export function nextInboxTitle(
  threads: ReadonlyArray<InboxThreadCandidate>,
  environmentId: EnvironmentId,
  dateKey: string,
): string {
  const highest = Math.max(
    0,
    ...inboxesOfDay(threads, environmentId, dateKey).map((entry) => entry.suffix),
  );
  return inboxTitle(dateKey, highest + 1);
}

/** Where an inbox thread goes: an environment and a project in it. */
export interface InboxPlace {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

/** The project fields that the place choice reads. */
export interface InboxProjectCandidate {
  readonly environmentId: EnvironmentId;
  readonly id: ProjectId;
  readonly archivedAt?: string | null | undefined;
  readonly deletedAt?: string | null | undefined;
}

/**
 * Where to send or create an inbox: the first `preferred` environment where the user can
 * operate, with its preferred project if still open, else its first open project. Else the
 * first open project of any allowed environment. Null if no place exists.
 */
export function chooseInboxPlace(input: {
  readonly preferred: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId?: ProjectId | undefined;
  }>;
  readonly projects: ReadonlyArray<InboxProjectCandidate>;
  readonly canOperate: (environmentId: EnvironmentId) => boolean;
}): InboxPlace | null {
  const open = input.projects.filter(
    (project) => project.archivedAt == null && project.deletedAt == null,
  );
  const allowed = new Map<EnvironmentId, boolean>();
  const canOperate = (environmentId: EnvironmentId) => {
    let result = allowed.get(environmentId);
    if (result === undefined) {
      result = input.canOperate(environmentId);
      allowed.set(environmentId, result);
    }
    return result;
  };
  for (const { environmentId, projectId } of input.preferred) {
    if (!canOperate(environmentId)) continue;
    const project =
      open.find(
        (candidate) => candidate.environmentId === environmentId && candidate.id === projectId,
      ) ?? open.find((candidate) => candidate.environmentId === environmentId);
    if (project !== undefined) return { environmentId, projectId: project.id };
  }
  const project = open.find((candidate) => canOperate(candidate.environmentId));
  return project === undefined
    ? null
    : { environmentId: project.environmentId, projectId: project.id };
}

const INBOX_PROCEDURE = [
  "Procedure:",
  "- Read the source thread with `t3_thread_read` for context before you answer Darkpi.",
  '- If Darkpi asks, ask the worker with `t3_thread_send` (mode queue). Start that message with "Question from Darkpi\'s inbox:".',
  "- If `t3_thread_send` to the worker is refused, tell Darkpi that this inbox cannot reach this worker, and continue the discussion with what the source thread shows.",
  "- Answer the question with `t3_pending_request` action `respond` ONLY after Darkpi states the answer in this thread. Never choose the answer yourself.",
  "- In `respond`, pass threadId, requestId and `answers`: an object keyed by question id. A single-select answer is the option label as a string. A multiSelect answer is an array of option labels. A free-text answer is a string.",
  "- If `respond` is refused because the worker runs with broader permissions than this inbox, tell Darkpi to submit the agreed answer on the Questions page.",
  "- Reply in Taiwan Traditional Chinese (台灣正體中文) unless Darkpi writes in another language.",
].join("\n");

function questionLines(item: QuestionListItem): string[] {
  const total = item.questions.length;
  return item.questions.flatMap((question, index) => [
    "",
    `Question ${index + 1} of ${total} (id: ${question.id}, ${question.multiSelect ? "pick one or more" : "pick one"}): ${question.header}`,
    question.question,
    ...question.options.map(
      (option) =>
        `- ${option.label}${option.value === undefined || option.value === option.label ? "" : ` (value: ${option.value})`}: ${option.description}`,
    ),
  ]);
}

/**
 * The message that Discuss sends to the inbox. It carries everything the inbox agent needs to
 * take over in a fresh thread, and no transcript text of the source thread.
 */
export function buildDiscussMessage(item: QuestionListItem, remark: string): string {
  const note = item.amendNote?.trim() ?? "";
  const trimmedRemark = remark.trim();
  return [
    `Discuss question ${item.requestId} (revision ${item.revision}) from thread ${item.threadId}: ${item.threadTitle}`,
    ...(item.projectTitle === null ? [] : [`Project: ${item.projectTitle}`]),
    ...questionLines(item),
    ...(note.length === 0 ? [] : ["", `Amend note from the worker: ${note}`]),
    ...(trimmedRemark.length === 0 ? [] : ["", `Darkpi: ${trimmedRemark}`]),
    "",
    `Question ids for \`answers\`: ${item.questions.map((question) => question.id).join(", ")}`,
    "",
    INBOX_PROCEDURE,
  ].join("\n");
}

/** The first message of an inbox that "New inbox" opens. It states only the procedure. */
export function buildNewInboxMessage(): string {
  return [
    "This thread is Darkpi's question inbox. Darkpi sends questions from other threads here to discuss them before answering.",
    "Reply now with one short line that says the inbox is ready. Do not summarize threads. Then wait for the first question. For each question:",
    "",
    INBOX_PROCEDURE,
  ].join("\n");
}
