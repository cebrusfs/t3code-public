/**
 * The messages that tell an agent what happened to a `t3_question` question: an answer (D-23) or
 * a dismissal by the user (D-24). Each names the request, so the agent knows which question it is.
 * See docs/darkpi/plans/001-question-inbox.md, section 5.2.
 */
import type { OrchestrationV2TurnItem, OrchestrationV2UserInputQuestion } from "@t3tools/contracts";

/** The message id prefix of a dismissal notice. An answer uses `async-answer:`. */
export const ASYNC_DISMISS_MESSAGE_PREFIX = "async-dismiss:";

type DismissalNotice = NonNullable<
  Extract<OrchestrationV2TurnItem, { readonly type: "user_input_request" }>["dismissalNotice"]
>;

/** D-25: the state of each dismissal notice that waits or went inline, by request id. */
export const dismissalNoticeStates = (
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
): ReadonlyMap<string, DismissalNotice> =>
  new Map(
    turnItems.flatMap((item) =>
      item.type === "user_input_request" && item.dismissalNotice !== undefined
        ? [[item.requestId, item.dismissalNotice] as const]
        : [],
    ),
  );

/**
 * D-25: whether a replay of earlier runs (a context handoff) may show this item. The timeline row
 * of an inline notice counts only in the run that delivered it. A notice that waits, was dropped,
 * or went with another turn reaches the model inline or not at all, so a stale row stays out. A
 * steered notice has no state and stays in the replay.
 */
export const replaysDismissalNoticeRow = (
  item: OrchestrationV2TurnItem,
  states: ReadonlyMap<string, DismissalNotice>,
): boolean => {
  if (item.type !== "user_message" || !item.messageId.startsWith(ASYNC_DISMISS_MESSAGE_PREFIX)) {
    return true;
  }
  const state = states.get(item.messageId.slice(ASYNC_DISMISS_MESSAGE_PREFIX.length));
  return state === undefined || (state.status === "delivered" && state.runId === item.runId);
};

const escapeText = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
// A line break would split the opening tag, so attributes encode it too.
const escapeAttribute = (value: string) =>
  escapeText(value).replaceAll('"', "&quot;").replaceAll("\r", "&#13;").replaceAll("\n", "&#10;");

type AnswerKind = "option" | "options" | "none" | "text" | "attachment";

/**
 * How the user answered one question, in this order: attachments only, an empty list (`none`),
 * any text that is no option (`text`), one option, a list of options. The order and the
 * reasons are in docs/darkpi/plans/001-question-inbox.md, section 5.2 (D-23).
 */
const classifyAnswer = (
  question: Pick<OrchestrationV2UserInputQuestion, "options">,
  answer: string | ReadonlyArray<string> | undefined,
  attachmentCount: number,
): { readonly kind: AnswerKind; readonly body: string } => {
  const isOption = (text: string) =>
    question.options.some((option) => option.label === text || option.value === text);
  const entries = (typeof answer === "string" ? [answer] : (answer ?? []))
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (entries.length === 0) {
    if (attachmentCount > 0) return { kind: "attachment", body: "" };
    return { kind: Array.isArray(answer) ? "none" : "text", body: "" };
  }
  const body = entries.join("\n");
  if (!entries.every(isOption)) return { kind: "text", body };
  return { kind: Array.isArray(answer) ? "options" : "option", body };
};

/** One answered question as a block the agent can parse. */
export const t3QuestionAnswerBlock = (input: {
  readonly requestId: string;
  readonly question: Pick<OrchestrationV2UserInputQuestion, "header" | "question" | "options">;
  readonly answer: string | ReadonlyArray<string> | undefined;
  readonly attachmentCount: number;
}): string => {
  const { kind, body } = classifyAnswer(input.question, input.answer, input.attachmentCount);
  const attachments = input.attachmentCount > 0 ? ` attachments="${input.attachmentCount}"` : "";
  return [
    `<question_answer request_id="${escapeAttribute(input.requestId)}" header="${escapeAttribute(input.question.header)}"${attachments}>`,
    "<question>",
    escapeText(input.question.question.trim()),
    "</question>",
    `<answer kind="${kind}">${escapeText(body)}</answer>`,
    "</question_answer>",
  ].join("\n");
};

/** The notice that the user dismissed a question (D-24). */
export const t3QuestionDismissedBlock = (input: {
  readonly requestId: string;
  readonly headers: ReadonlyArray<string>;
}): string =>
  [
    `<question_dismissed request_id="${escapeAttribute(input.requestId)}" header="${escapeAttribute(input.headers.join(", "))}">`,
    "The user dismissed this question without an answer. Use your own judgment and do not ask it again.",
    "</question_dismissed>",
  ].join("\n");
