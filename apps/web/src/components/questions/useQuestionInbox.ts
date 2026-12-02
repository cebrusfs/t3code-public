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
import { chooseInboxPlace, findCurrentInbox, localDateKey, nextInboxTitle } from "./inbox.logic";
import { resolveInboxModelSelection } from "./inboxModelSelection";

export interface InboxSendInput {
  /** Places to try in order, for example the environment and project of the question. */
  readonly preferred: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId?: ProjectId | undefined;
  }>;
  readonly text: string;
  /** Open the next numbered inbox of today, even if one exists. */
  readonly newInbox?: boolean;
}

// One send at a time per environment, across every card and the page header. A second send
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
 * Sends one message to today's inbox thread and opens that thread. The inbox goes to the first
 * preferred environment where the user can operate, else to any such environment. If that
 * environment has no inbox for today, or `newInbox` is set, it creates the next one in `auto`
 * runtime mode (D-13). Resolves to an error text, or null on success.
 */
export function useInboxSend(): (input: InboxSendInput) => Promise<string | null> {
  const m = useMessages();
  const navigate = useNavigate();
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });

  const sendInPlace = async (
    environmentId: EnvironmentId,
    projectId: ProjectId,
    text: string,
    newInbox: boolean,
  ): Promise<string | null> => {
    const threads = readThreadShells();
    const dateKey = localDateKey(new Date());
    const current = newInbox ? null : findCurrentInbox(threads, environmentId, dateKey);
    const createdAt = new Date().toISOString();
    const message = { messageId: newMessageId(), role: "user" as const, text, attachments: [] };
    let threadId: ThreadId;
    let result;
    if (current !== null) {
      threadId = current.id;
      // Queue: a second question waits for the inbox agent to finish its reply.
      result = await startTurn({
        environmentId,
        input: {
          threadId,
          message,
          runtimeMode: current.runtimeMode,
          interactionMode: current.interactionMode,
          dispatchMode: "queue",
          createdAt,
        },
      });
    } else {
      const modelSelection = resolveInboxModelSelection(scopeProjectRef(environmentId, projectId));
      if (modelSelection === null) return m(msg("No model is available for a new inbox."));
      threadId = newThreadId();
      const title = nextInboxTitle(threads, environmentId, dateKey);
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
      if (isAtomCommandInterrupted(result)) return null;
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

  return async ({ preferred, text, newInbox = false }) => {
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
    return serialize(place.environmentId, () =>
      sendInPlace(place.environmentId, place.projectId, text, newInbox),
    );
  };
}
