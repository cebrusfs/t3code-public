import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthTerminalOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { projectScriptCwd, projectScriptRuntimeEnv } from "@t3tools/shared/projectScripts";
import { msg, useMessages } from "gt-react";

import { randomUUID } from "~/lib/utils";
import { composerTargetKey, type ComposerThreadTarget } from "../../composerDraftStore";
import type { ComposerHandleRef } from "../../composerHandleContext";
import {
  parseComposerShellCommandLine,
  shellCommandTerminalContext,
} from "../../lib/composerShellCommand";
import { readEnvironmentScope } from "../../state/session";
import { terminalEnvironment } from "../../state/terminal";
import { useAtomCommand } from "../../state/use-atom-command";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  cancelHeldComposerSend,
  joinPreparedImagesToDraft,
  trackRunningShellCommand,
} from "./preparingComposerImages";

interface ComposerShellCommandInput {
  readonly environmentId: EnvironmentId;
  readonly routeThreadKey: string;
  readonly currentRouteThreadKeyRef: { readonly current: string | null };
  readonly projectRoot: string | null;
  readonly worktreePath: string | null;
  readonly composerRef: ComposerHandleRef;
  readonly composerDraftTarget: ComposerThreadTarget;
}

/**
 * Runs a shell command on the environment server and attaches its output to the draft as
 * terminal context. A send made while it runs waits for the output. `runShellCommandLine`
 * takes a draft's `! <command>` (false for other drafts) and removes it from the draft first;
 * `runShellCommand` takes a command from elsewhere, such as a code block in a message.
 */
export function useComposerShellCommand(input: ComposerShellCommandInput) {
  const m = useMessages();
  const runCommand = useAtomCommand(terminalEnvironment.runCommand, {
    label: "composer shell command",
    reportFailure: false,
  });

  const runShellCommand = (command: string, beforeRun?: () => void): boolean => {
    if (input.projectRoot === null) return false;
    const { environmentId, routeThreadKey, currentRouteThreadKeyRef, composerRef } = input;
    if (!readEnvironmentScope(environmentId, AuthTerminalOperateScope)) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: m(msg("Command not run")),
          description: m(msg("You do not have permission to run commands in this environment.")),
        }),
      );
      return true;
    }

    beforeRun?.();
    const targetKey = composerTargetKey(input.composerDraftTarget);
    const runId = randomUUID();
    const finishRunning = trackRunningShellCommand(targetKey, {
      runId,
      environmentId,
      command,
    });

    void runCommand({
      environmentId,
      input: {
        cwd: projectScriptCwd({
          project: { cwd: input.projectRoot },
          worktreePath: input.worktreePath,
        }),
        command,
        runId,
        env: projectScriptRuntimeEnv({
          project: { cwd: input.projectRoot },
          worktreePath: input.worktreePath,
        }),
      },
    })
      .then((result) => {
        if (result._tag === "Failure") {
          cancelHeldComposerSend(targetKey);
          if (isAtomCommandInterrupted(result)) return;
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: m(msg("Command failed to run")),
              description:
                thrownErrorMessage(squashAtomCommandFailure(result), m) ??
                m(msg("An error occurred.")),
            }),
          );
          return;
        }
        // The composer on screen belongs to another thread once the user leaves this one.
        if (currentRouteThreadKeyRef.current !== routeThreadKey) {
          cancelHeldComposerSend(targetKey);
          toastManager.add(
            stackedThreadToast({
              type: "info",
              title: m(msg("Command output not attached")),
              description: m(msg("You left the thread before the command finished.")),
            }),
          );
          return;
        }
        const context = shellCommandTerminalContext(runId, command, result.value);
        joinPreparedImagesToDraft(() => composerRef.current?.addTerminalContext(context));
      })
      .finally(finishRunning);
    return true;
  };

  const runShellCommandLine = (prompt: string, replaceDraft: (prompt: string) => void) => {
    const line = parseComposerShellCommandLine(prompt);
    if (line === null) return false;
    return runShellCommand(line.command, () => replaceDraft(line.remainingPrompt));
  };

  return { runShellCommand, runShellCommandLine };
}
