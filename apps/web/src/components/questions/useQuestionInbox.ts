import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg, useMessages } from "gt-react";

import { newMessageId, newThreadId } from "~/lib/utils";
import { readProjects, readThreadShells, waitForThreadShell } from "../../state/entities";
import { readPrimaryEnvironmentId } from "../../state/environments";
import { readEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { DEFAULT_INTERACTION_MODE } from "../../types";
import { toastManager } from "../ui/toast";
import {
  chooseInboxPlace,
  findCurrentInbox,
  localDateKey,
  nextInboxTitle,
  type InboxPlace,
} from "./inbox.logic";
import { resolveInboxModelSelection } from "./inboxModelSelection";

export interface InboxSendInput {
  /** Places to try in order, for example the environment and project of the question. */
  readonly preferred: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId?: ProjectId | undefined;
  }>;
  readonly text: string;
}

// One send at a time per environment, across every card. A second send
// waits until the first one's new inbox is in the thread list, so it finds that inbox instead
// of creating another.
const sendQueues = new Map<EnvironmentId, Promise<unknown>>();

function serialize<A>(environmentId: EnvironmentId, task: () => Promise<A>): Promise<A> {
  const previous = sendQueues.get(environmentId) ?? Promise.resolve();
  const run = previous.then(task, task);
  const settled = run.catch(() => undefined);
  sendQueues.set(environmentId, settled);
  void settled.then(() => {
    if (sendQueues.get(environmentId) === settled) sendQueues.delete(environmentId);
  });
  return run;
}

function canOperate(environmentId: EnvironmentId): boolean {
  return readEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
}

/**
 * Sends one message to today's inbox of the question's project (D-18) and opens it. If that
 * project cannot hold it, a toast names the project that does. A missing inbox is created in
 * `auto` runtime mode (D-13). Resolves to an error text, or null on success.
 */
export function useInboxSend(): (input: InboxSendInput) => Promise<string | null> {
  const m = useMessages();
  const navigate = useNavigate();
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });

  // `interrupted`: the send was cancelled, so there is nothing to report.
  const sendInPlace = async (
    place: InboxPlace,
    text: string,
  ): Promise<string | "interrupted" | null> => {
    const { environmentId, projectId } = place;
    const threads = readThreadShells();
    const dateKey = localDateKey(new Date());
    const current = findCurrentInbox(threads, place, dateKey);
    const createdAt = new Date().toISOString();
    const message = { messageId: newMessageId(), role: "user" as const, text, attachments: [] };
    let threadId: ThreadId;
    let result;
    if (current !== null) {
      threadId = current.id;
      // Queue: a second question waits for the inbox agent to finish its reply. D-17: each
      // Discuss message holds all it needs (D-08), so the agent starts it in a fresh provider
      // session, like /clear. The server keeps the flag on a queued message.
      result = await startTurn({
        environmentId,
        input: {
          threadId,
          message,
          runtimeMode: current.runtimeMode,
          interactionMode: current.interactionMode,
          dispatchMode: "queue",
          freshContext: true,
          createdAt,
        },
      });
    } else {
      const modelSelection = resolveInboxModelSelection(scopeProjectRef(environmentId, projectId));
      if (modelSelection === null) return m(msg("No model is available for a new inbox."));
      threadId = newThreadId();
      const title = nextInboxTitle(threads, place, dateKey);
      result = await startTurn({
        environmentId,
        input: {
          threadId,
          message,
          modelSelection,
          runtimeMode: "auto",
          interactionMode: DEFAULT_INTERACTION_MODE,
          bootstrap: {
            createThread: {
              projectId,
              title,
              modelSelection,
              runtimeMode: "auto",
              interactionMode: DEFAULT_INTERACTION_MODE,
              branch: null,
              worktreePath: null,
              createdAt,
            },
          },
          createdAt,
        },
      });
    }
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return "interrupted";
      return (
        thrownErrorMessage(squashAtomCommandFailure(result), m) ??
        m(msg("Failed to send the message to the inbox."))
      );
    }
    const threadRef = scopeThreadRef(environmentId, threadId);
    // The thread page sends an unknown thread back home, so wait until the list has it.
    if (current === null) await waitForThreadShell(threadRef);
    await navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) });
    return null;
  };

  return async ({ preferred, text }) => {
    const primaryEnvironmentId = readPrimaryEnvironmentId();
    const place = chooseInboxPlace({
      preferred: [
        ...preferred,
        ...(primaryEnvironmentId === null ? [] : [{ environmentId: primaryEnvironmentId }]),
      ],
      projects: readProjects(),
      canOperate,
    });
    if (place === null) {
      return m(
        msg(
          "No project can hold an inbox. Open a project on a connection that can change threads.",
        ),
      );
    }
    const outcome = await serialize(place.environmentId, () => sendInPlace(place, text));
    if (outcome === "interrupted") return null;
    const failure = outcome;
    const wanted = preferred[0];
    // D-18: the question's own project could not hold the inbox, so say where it went.
    if (
      failure === null &&
      wanted !== undefined &&
      (wanted.environmentId !== place.environmentId || wanted.projectId !== place.projectId)
    ) {
      const project = readProjects().find(
        (candidate) =>
          candidate.environmentId === place.environmentId && candidate.id === place.projectId,
      );
      toastManager.add({
        type: "info",
        title: m(
          msg`The question's project cannot hold the inbox, so it is in ${{ project: project?.title ?? place.projectId }}.`,
        ),
      });
    }
    return failure;
  };
}
