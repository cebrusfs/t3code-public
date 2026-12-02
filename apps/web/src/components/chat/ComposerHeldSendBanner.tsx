import { mSource, msg, useGT, plural, part } from "gt-react";

import { composerTargetKey, type ComposerThreadTarget } from "../../composerDraftStore";
import type { MessageResolver } from "../../i18n/messages";
import { terminalEnvironment } from "../../state/terminal";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import {
  isShellCommandStopping,
  setShellCommandStopping,
  usePreparingComposerImages,
  useRunningShellCommands,
  useShellCommandStopping,
  type RunningShellCommand,
} from "./preparingComposerImages";

export const HELD_COMPOSER_SEND_BANNER_ID = "held-composer-send";

function HeldComposerSendStatus({ draftTarget }: { readonly draftTarget: ComposerThreadTarget }) {
  const gt = useGT();
  const targetKey = composerTargetKey(draftTarget);
  const preparingCount = usePreparingComposerImages(targetKey).length;
  const runningCount = useRunningShellCommands(targetKey).length;
  const label =
    preparingCount > 0
      ? gt`${plural(
          { count: preparingCount },
          {
            one: "Sending once image is ready",
            other: part`Sending once ${{ count: preparingCount }} images are ready`,
          },
        )}`
      : runningCount > 0
        ? gt`${plural(
            { count: runningCount },
            {
              one: "Sending once the command finishes",
              other: part`Sending once ${{ count: runningCount }} commands finish`,
            },
          )}`
        : gt`Sending message`;
  return <span aria-live="polite">{label}</span>;
}

const RUNNING_SHELL_COMMANDS_BANNER_ID = "running-shell-commands";

function shellCommandLine(running: RunningShellCommand): string {
  return `! ${running.command.split("\n", 1)[0]}`;
}

/** Kills a running `!` command; the output it printed so far still joins the draft. */
function StopShellCommandButton({ running }: { readonly running: RunningShellCommand }) {
  const gt = useGT();
  const stopCommand = useAtomCommand(terminalEnvironment.stopCommand, {
    label: "stop composer shell command",
  });
  // In the store, not in this button: the button remounts when the banner changes its layout.
  const stopping = useShellCommandStopping(running.runId);
  const stop = () => {
    if (isShellCommandStopping(running.runId)) return;
    setShellCommandStopping(running.runId, true);
    void stopCommand({
      environmentId: running.environmentId,
      input: { runId: running.runId },
    }).then((result) => {
      // The entry leaves the banner when the command ends; a failed request can be tried again.
      if (result._tag === "Failure") setShellCommandStopping(running.runId, false);
    });
  };
  return (
    <Button
      size="xs"
      variant="ghost"
      disabled={stopping}
      aria-label={gt`Stop ${{ command: shellCommandLine(running) }}`}
      onPointerDown={(event) => event.preventDefault()}
      onClick={stop}
    >
      {stopping ? <Spinner size="xs" aria-hidden="true" /> : null}
      {stopping
        ? gt({ context: "a running shell command" })`Stopping`
        : gt({ context: "verb, stops a running shell command" })`Stop`}
    </Button>
  );
}

/**
 * Shown while composer `!` commands run; their output joins the draft when each one ends.
 * Each command has a Stop button, so a command that hangs does not hold a send until it times out.
 */
export function runningShellCommandsBannerItem(
  commands: ReadonlyArray<RunningShellCommand>,
  resolve: MessageResolver = mSource,
): ComposerBannerStackItem {
  const single = commands.length === 1 ? commands[0] : undefined;
  return {
    id: RUNNING_SHELL_COMMANDS_BANNER_ID,
    variant: "info",
    icon: <Spinner size="xs" aria-hidden="true" />,
    title: (
      <span aria-live="polite">
        {resolve(
          msg`${plural(
            { count: commands.length },
            {
              one: "Running command",
              other: part`Running ${{ count: commands.length }} commands`,
            },
          )}`,
        )}
      </span>
    ),
    ...(single
      ? {
          description: <span className="block truncate font-mono">{shellCommandLine(single)}</span>,
          actions: <StopShellCommandButton key={single.runId} running={single} />,
        }
      : {
          children: (
            <ul className="flex flex-col">
              {commands.map((running) => (
                <li key={running.runId} className="flex min-w-0 items-center gap-2">
                  <span className="min-w-0 grow truncate font-mono text-muted-foreground">
                    {shellCommandLine(running)}
                  </span>
                  <StopShellCommandButton running={running} />
                </li>
              ))}
            </ul>
          ),
        }),
  };
}

/** Shown while a send waits for pasted or dropped images to finish compressing. */
export function heldComposerSendBannerItem(
  input: {
    readonly draftTarget: ComposerThreadTarget;
    readonly onCancel: () => void;
  },
  resolve: MessageResolver = mSource,
): ComposerBannerStackItem {
  return {
    id: HELD_COMPOSER_SEND_BANNER_ID,
    variant: "info",
    icon: <Spinner size="xs" aria-hidden="true" />,
    title: <HeldComposerSendStatus draftTarget={input.draftTarget} />,
    description: resolve(msg("Edit or press Esc to cancel")),
    actions: (
      <Button
        size="xs"
        variant="ghost"
        onPointerDown={(event) => event.preventDefault()}
        onClick={input.onCancel}
      >
        {resolve(msg("Cancel"))}
      </Button>
    ),
  };
}
