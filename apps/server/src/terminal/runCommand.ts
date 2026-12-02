import {
  TerminalRunCommandError,
  type TerminalRunCommandInput,
  type TerminalRunCommandResult,
  type TerminalStopCommandInput,
  type TerminalStopCommandResult,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import { ProcessRunner } from "../processRunner.ts";

const RUN_COMMAND_TIMEOUT = "2 minutes";
// The run's own timer kills the command and keeps its output; this limit only catches a kill that hangs.
const RUN_COMMAND_BACKSTOP_TIMEOUT = "3 minutes";
// The composer keeps at most 64,000 characters of one terminal context.
const RUN_COMMAND_MAX_OUTPUT_BYTES = 48 * 1024;
const TRUNCATED_MARKER = "\n[output truncated]";

export function runCommandShell(
  command: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): { readonly command: string; readonly args: ReadonlyArray<string> } {
  if (platform === "win32") {
    return { command: env.ComSpec ?? "cmd.exe", args: ["/d", "/s", "/c", command] };
  }
  return { command: env.SHELL ?? "/bin/sh", args: ["-c", command] };
}

type StopReason = "stopped" | "timedOut";

// Commands that `terminal.stopCommand` can stop, by run ID. Each run removes its own entry when it ends.
const runningCommands = new Map<string, Deferred.Deferred<StopReason>>();

/** The number of commands that a run ID can stop now. */
export const runningTerminalCommandCount = () => runningCommands.size;

/** Runs one non-interactive shell command for a composer `!` line. */
export const runTerminalCommand = Effect.fn("TerminalRunCommand.run")(function* (
  input: TerminalRunCommandInput,
  options?: { readonly timeout?: Duration.Input | undefined },
) {
  const runner = yield* ProcessRunner;
  const shell = runCommandShell(
    input.command,
    yield* HostProcess.Platform,
    yield* HostProcess.Environment,
  );
  const stop = yield* Deferred.make<StopReason>();
  const runId = input.runId;
  // A second run with a live run ID would take over the first one's Stop, so it fails instead.
  const register = Effect.suspend(() => {
    if (runId === undefined) return Effect.void;
    if (runningCommands.has(runId)) {
      return Effect.fail(
        new TerminalRunCommandError({
          cwd: input.cwd,
          detail: `A command with run ID '${runId}' is already running.`,
        }),
      );
    }
    runningCommands.set(runId, stop);
    return Effect.void;
  });
  const unregister = Effect.sync(() => {
    if (runId !== undefined && runningCommands.get(runId) === stop) runningCommands.delete(runId);
  });
  // The first of a stop request and the time limit kills the command; its partial output stays.
  const kill = Deferred.await(stop).pipe(
    Effect.timeoutOrElse({
      duration: options?.timeout ?? RUN_COMMAND_TIMEOUT,
      orElse: () => Deferred.succeed(stop, "timedOut"),
    }),
    Effect.asVoid,
  );
  const output = yield* Effect.acquireUseRelease(
    register,
    () =>
      runner
        .run({
          ...shell,
          cwd: input.cwd,
          ...(input.env !== undefined ? { env: input.env } : {}),
          // An empty stdin ends commands that read it instead of holding them until the timeout.
          stdin: "",
          kill,
          timeout: RUN_COMMAND_BACKSTOP_TIMEOUT,
          timeoutBehavior: "timedOutResult",
          maxOutputBytes: RUN_COMMAND_MAX_OUTPUT_BYTES,
          outputMode: "truncate",
          truncatedMarker: TRUNCATED_MARKER,
        })
        .pipe(
          Effect.mapError(
            (error) => new TerminalRunCommandError({ cwd: input.cwd, detail: error.message }),
          ),
        ),
    () => unregister,
  );
  const stopReason = output.killed === true ? yield* Deferred.await(stop) : undefined;
  return {
    stdout: output.stdout,
    stderr: output.stderr,
    exitCode: output.code === null ? null : Number(output.code),
    timedOut: output.timedOut || stopReason === "timedOut",
    stopped: stopReason === "stopped",
    truncated: output.stdoutTruncated || output.stderrTruncated,
  } satisfies TerminalRunCommandResult;
});

/** Stops the composer `!` command with this run ID. An unknown or finished run ID is not an error. */
export const stopTerminalCommand = Effect.fn("TerminalRunCommand.stop")(function* (
  input: TerminalStopCommandInput,
) {
  const stop = runningCommands.get(input.runId);
  if (stop === undefined) return { found: false } satisfies TerminalStopCommandResult;
  yield* Deferred.succeed(stop, "stopped");
  return { found: true } satisfies TerminalStopCommandResult;
});
