import type { EnvironmentId, ProjectId, QuestionListItem, ThreadId } from "@t3tools/contracts";

import { questionImageMarkdown } from "../chat/questionMedia";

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
  readonly projectId: ProjectId;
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

/** Where an inbox thread goes: an environment and a project in it. */
export interface InboxPlace {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

// D-18: each project has its own inbox of the day.
function inboxesOfDay<T extends InboxThreadCandidate>(
  threads: ReadonlyArray<T>,
  place: InboxPlace,
  dateKey: string,
) {
  return threads.flatMap((thread) => {
    if (
      thread.environmentId !== place.environmentId ||
      thread.projectId !== place.projectId ||
      thread.deletedAt != null
    ) {
      return [];
    }
    const suffix = inboxSuffix(thread.title, dateKey);
    return suffix === null ? [] : [{ thread, suffix }];
  });
}

/**
 * The current inbox of a project (D-18): the thread of that project with today's inbox title and
 * the highest number that is not archived or deleted. Two devices can create the same title at
 * the same moment; then the earliest created thread wins, then the lowest id, so every send
 * picks the same one. Null if there is none.
 */
export function findCurrentInbox<T extends InboxThreadCandidate>(
  threads: ReadonlyArray<T>,
  place: InboxPlace,
  dateKey: string,
): T | null {
  let best: { readonly thread: T; readonly suffix: number } | null = null;
  for (const entry of inboxesOfDay(threads, place, dateKey)) {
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
 * The title of the next inbox of a project's day, one above the highest number in `threads`.
 * The client thread list has no archived threads, so after Darkpi archives today's inbox the
 * next one can repeat its title (D-19).
 */
export function nextInboxTitle(
  threads: ReadonlyArray<InboxThreadCandidate>,
  place: InboxPlace,
  dateKey: string,
): string {
  const highest = Math.max(
    0,
    ...inboxesOfDay(threads, place, dateKey).map((entry) => entry.suffix),
  );
  return inboxTitle(dateKey, highest + 1);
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

// D-20: Darkpi sees this message in the inbox as his own, so it is in Taiwan Traditional
// Chinese. Tool names, parameter names, ids and option labels are data and stay as they are.
const INBOX_PROCEDURE = [
  "處理步驟：",
  "- 回覆 Darkpi 之前，先用 `t3_thread_read` 讀來源對話，了解前因後果。",
  "- 只有在 Darkpi 要求時，才用 `t3_thread_send`（mode queue）詢問工作者，訊息開頭寫「來自 Darkpi 收件匣的問題：」。",
  "- 如果對工作者的 `t3_thread_send` 被拒絕，告訴 Darkpi 這個收件匣無法聯絡這個工作者，然後根據來源對話的內容繼續討論。",
  "- 只有在 Darkpi 於這個對話中說出答案之後，才用 `t3_pending_request` 的 `respond` 動作回答問題。絕對不要自己替 Darkpi 選答案。",
  "- 呼叫 `respond` 時，傳入 threadId、requestId 和 `answers`：一個以題目 id 為鍵的物件。單選的答案是選項 label 的字串；multiSelect 的答案是選項 label 的陣列；自由輸入的答案是字串。",
  "- 如果 `respond` 因為工作者的權限比這個收件匣寬而被拒絕，請 Darkpi 到「問題」（Questions）頁面送出討論好的答案。",
  "- 用台灣正體中文回覆，除非 Darkpi 用其他語言書寫。",
].join("\n");

function questionLines(item: QuestionListItem): string[] {
  const total = item.questions.length;
  return item.questions.flatMap((question, index) => [
    "",
    `問題 ${index + 1}/${total}（id：${question.id}，${question.multiSelect ? "可複選" : "單選"}）：${question.header}`,
    question.question,
    ...(question.options.length === 0 ? [] : ["選項："]),
    ...question.options.map(
      (option) =>
        `- ${option.label}${option.value === undefined || option.value === option.label ? "" : `（value：${option.value}）`}：${option.description}`,
    ),
    // D-21: the inbox agent sees the same material as the card.
    ...(question.explanation === undefined || question.explanation.trim().length === 0
      ? []
      : ["", "詳細說明：", question.explanation.trim()]),
    ...(question.images === undefined || question.images.length === 0
      ? []
      : ["", "附圖：", ...question.images.map(questionImageMarkdown)]),
  ]);
}

/**
 * The message that Discuss sends to the inbox. It carries everything the inbox agent needs to
 * take over in a fresh context (D-08, D-17), and no transcript text of the source thread.
 */
export function buildDiscussMessage(item: QuestionListItem, remark: string): string {
  const note = item.amendNote?.trim() ?? "";
  const trimmedRemark = remark.trim();
  return [
    `討論問題 ${item.requestId}（修訂 ${item.revision}），來自對話 ${item.threadId}：${item.threadTitle}`,
    ...(item.projectTitle === null ? [] : [`專案：${item.projectTitle}`]),
    ...questionLines(item),
    ...(note.length === 0 ? [] : ["", `工作者的修改說明：${note}`]),
    ...(trimmedRemark.length === 0 ? [] : ["", `Darkpi：${trimmedRemark}`]),
    "",
    `answers 用的題目 id：${item.questions.map((question) => question.id).join("、")}`,
    "",
    INBOX_PROCEDURE,
  ].join("\n");
}
