import type { QuestionList, QuestionListItem } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";

function sameQuestion(left: QuestionListItem, right: QuestionListItem): boolean {
  return (
    left.requestId === right.requestId &&
    left.revision === right.revision &&
    DateTime.toEpochMillis(left.updatedAt) === DateTime.toEpochMillis(right.updatedAt) &&
    left.threadId === right.threadId &&
    left.threadTitle === right.threadTitle &&
    left.projectId === right.projectId &&
    left.projectTitle === right.projectTitle &&
    left.providerInstanceId === right.providerInstanceId &&
    left.model === right.model &&
    left.amendNote === right.amendNote
  );
}

/**
 * Keeps the item objects of the previous list for questions that did not change. The server
 * sends the whole list after each change, so this lets a view re-render only the changed cards.
 * Returns the previous list itself when nothing changed.
 */
export function reuseUnchangedQuestions(
  previous: QuestionList | undefined,
  next: QuestionList,
): QuestionList {
  if (previous === undefined) return next;
  const previousById = new Map(previous.questions.map((item) => [item.requestId, item]));
  let changed = previous.questions.length !== next.questions.length;
  const questions = next.questions.map((item, index) => {
    const prior = previousById.get(item.requestId);
    if (prior !== undefined && sameQuestion(prior, item)) {
      if (previous.questions[index] !== prior) changed = true;
      return prior;
    }
    changed = true;
    return item;
  });
  return changed ? { questions } : previous;
}

/** The open questions of every environment whose list has loaded. A failed or old server adds none. */
export function countOpenQuestions(
  results: ReadonlyArray<AsyncResult.AsyncResult<QuestionList, unknown>>,
): number {
  let count = 0;
  for (const result of results) {
    const list = AsyncResult.getOrElse(result, () => null);
    if (list !== null) count += list.questions.length;
  }
  return count;
}
