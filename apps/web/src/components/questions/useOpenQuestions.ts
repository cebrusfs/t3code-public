import { useAtomValue } from "@effect/atom-react";

import { useConnectedEnvironmentIds } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import type { QuestionSource } from "./questions.logic";

// One key for one set of environments, so the order they connect in does not open a new family member.
function environmentIdsKey(ids: ReadonlyArray<string>): string {
  return JSON.stringify(ids.toSorted());
}

/** The live question list of every connected environment. One subscription per environment. */
export function useOpenQuestionSources(): ReadonlyArray<QuestionSource> {
  const key = environmentIdsKey(useConnectedEnvironmentIds());
  return useAtomValue(serverEnvironment.questionsLiveAcross(key));
}

/** The number of open questions in all connected environments. */
export function useOpenQuestionCount(): number {
  const key = environmentIdsKey(useConnectedEnvironmentIds());
  return useAtomValue(serverEnvironment.questionsOpenCountAcross(key));
}
