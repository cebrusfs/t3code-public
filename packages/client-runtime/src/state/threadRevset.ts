import { JjRevset, type ThreadVcsScope, type VcsStatusResult } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { colocatedJjCheckout } from "./gitActions.ts";

const isJjRevset = Schema.is(JjRevset);

/** Sent to the thread's agent, so it stays English like every other agent prompt. */
export const THREAD_REVSET_AGENT_PROMPT =
  "Choose the jj revset that holds this thread's work and set it with the `t3_thread_revset` tool, so the Changes view shows that work as one diff. Use one connected stack of this thread's own changes, such as `trunk()..<its bookmark>`, never a megamerge or anything trunk already has. Reply with the revset you chose.";

/** A jj checkout, or a thread that already has revisions chosen, can show its revset. */
export function offersThreadRevset(
  status: Pick<VcsStatusResult, "vcs"> | null | undefined,
  vcsScope: ThreadVcsScope | null | undefined,
): boolean {
  return vcsScope != null || colocatedJjCheckout(status) !== null;
}

/** The scope a typed revset sets: null clears it, undefined means the text cannot be one. */
export function threadVcsScopeFromInput(text: string): ThreadVcsScope | null | undefined {
  const revset = text.trim();
  if (revset.length === 0) return null;
  return isJjRevset(revset) ? { kind: "jj", revset } : undefined;
}

// An example, not a guess: in a megamerge the nearest bookmark is the merge itself, which spans
// every stack. Working out the thread's own stack is what "Ask the agent" is for.
export const THREAD_REVSET_EXAMPLE = "trunk()..my-bookmark";
