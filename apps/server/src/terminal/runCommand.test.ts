import { TerminalRunCommandError } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import * as ChildProcess from "effect/process/ChildProcess";

import * as ProcessLauncher from "../process/ProcessLauncher.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  runCommandShell,
  runningTerminalCommandCount,
  runTerminalCommand,
  stopTerminalCommand,
} from "./runCommand.ts";

describe("runCommandShell", () => {
  it("runs the command with the user's shell on POSIX", () => {
    expect(runCommandShell("ls -la", "linux", { SHELL: "/usr/bin/zsh" })).toEqual({
      command: "/usr/bin/zsh",
      args: ["-c", "ls -la"],
    });
    expect(runCommandShell("ls", "darwin", {})).toEqual({ command: "/bin/sh", args: ["-c", "ls"] });
  });

  it("runs the command with cmd.exe on Windows", () => {
    expect(runCommandShell("dir", "win32", {})).toEqual({
      command: "cmd.exe",
      args: ["/d", "/s", "/c", "dir"],
    });
  });
});

describe("runTerminalCommand", () => {
  it.effect("closes stdin, bounds the run, and reports the exit code", () => {
    const calls: ProcessRunner.ProcessRunInput[] = [];
    const runner = Layer.succeed(ProcessRunner.ProcessRunner, {
      run: (input) => {
        calls.push(input);
        return Effect.succeed({
          stdout: "out\n",
          stderr: "err\n",
          code: ChildProcessSpawner.ExitCode(2),
          timedOut: false,
          stdoutTruncated: true,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        });
      },
    });
    return Effect.gen(function* () {
      const result = yield* runTerminalCommand({
        cwd: "/repo",
        command: "make test",
        env: { T3CODE_PROJECT_ROOT: "/repo" },
      }).pipe(Effect.provide(runner));
      expect(result).toEqual({
        stdout: "out\n",
        stderr: "err\n",
        exitCode: 2,
        timedOut: false,
        stopped: false,
        truncated: true,
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        cwd: "/repo",
        env: { T3CODE_PROJECT_ROOT: "/repo" },
        stdin: "",
        // A backstop only; the run's own 2-minute timer kills the command and keeps its output.
        timeout: "3 minutes",
        timeoutBehavior: "timedOutResult",
        outputMode: "truncate",
      });
      expect(calls[0]!.kill).toBeDefined();
      expect(calls[0]!.args.at(-1)).toBe("make test");
    });
  });

  it.effect("reports a spawn failure as a terminal error", () => {
    const runner = Layer.succeed(ProcessRunner.ProcessRunner, {
      run: (input) =>
        Effect.fail(
          new ProcessRunner.ProcessSpawnError({
            command: input.command,
            argumentCount: input.args.length,
            cwd: input.cwd,
            cause: new Error("ENOENT"),
          }),
        ),
    });
    return Effect.gen(function* () {
      const error = yield* runTerminalCommand({ cwd: "/missing", command: "ls" }).pipe(
        Effect.provide(runner),
        Effect.flip,
      );
      expect(error).toBeInstanceOf(TerminalRunCommandError);
      expect(error.cwd).toBe("/missing");
    });
  });
});

describe("runTerminalCommand with a real shell", () => {
  const linuxOnly = HostProcess.Platform.defaultValue() !== "linux";
  const withShell = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(HostProcess.Environment, { ...process.env, SHELL: "/bin/sh" }),
      Effect.scoped,
      // The server launches commands through the helper process, so the tests do too.
      Effect.provide(
        ProcessRunner.layer.pipe(
          Layer.provide(ProcessLauncher.layerServer),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    );

  it.live.skipIf(linuxOnly)("stops a run by its run ID and keeps the partial output", () =>
    withShell(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-run-command-stop-" });
        const ready = `${dir}/ready`;
        yield* spawner.string(ChildProcess.make("mkfifo", [ready]));
        const run = yield* runTerminalCommand({
          cwd: dir,
          // Writing the FIFO blocks until the test reads it, so the output is there before the stop.
          command: `echo before; echo ready > ${ready}; sleep 30`,
          runId: "run-stop",
        }).pipe(Effect.forkChild);
        expect((yield* fs.readFileString(ready)).trim()).toBe("ready");
        expect(runningTerminalCommandCount()).toBe(1);

        expect(yield* stopTerminalCommand({ runId: "run-stop" })).toEqual({ found: true });
        // A grandchild that outlives the stop holds stdout open for 30 seconds.
        const result = yield* Fiber.join(run).pipe(Effect.timeout("10 seconds"));

        expect(result).toEqual({
          stdout: "before\n",
          stderr: "",
          exitCode: null,
          timedOut: false,
          stopped: true,
          truncated: false,
        });
        expect(runningTerminalCommandCount()).toBe(0);
        expect(yield* stopTerminalCommand({ runId: "run-stop" })).toEqual({ found: false });
      }),
    ),
  );

  it.live.skipIf(linuxOnly)("keeps the partial output when the time limit ends a run", () =>
    withShell(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-run-command-timeout-" });
        const result = yield* runTerminalCommand(
          { cwd: dir, command: "echo before; sleep 30", runId: "run-timeout" },
          { timeout: "1 second" },
        );

        expect(result).toEqual({
          stdout: "before\n",
          stderr: "",
          exitCode: null,
          timedOut: true,
          stopped: false,
          truncated: false,
        });
        expect(runningTerminalCommandCount()).toBe(0);
      }),
    ),
  );

  it.live.skipIf(linuxOnly)("removes the run ID when a command ends by itself", () =>
    withShell(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-run-command-done-" });
        // `cat` waits for the empty stdin, so the command cannot exit before the server writes it.
        const result = yield* runTerminalCommand({
          cwd: dir,
          command: "cat; echo done",
          runId: "run-done",
        });

        expect(result).toMatchObject({ stdout: "done\n", exitCode: 0, stopped: false });
        expect(runningTerminalCommandCount()).toBe(0);
        expect(yield* stopTerminalCommand({ runId: "run-done" })).toEqual({ found: false });
      }),
    ),
  );
});

describe("runTerminalCommand run IDs", () => {
  it.effect("rejects a second run with a run ID that is still running", () => {
    const started = Deferred.makeUnsafe<void>();
    // The run ends only when its kill completes, as a hung command does.
    const runner = Layer.succeed(ProcessRunner.ProcessRunner, {
      run: (input) =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(input.kill ?? Effect.never),
          Effect.as({
            stdout: "partial\n",
            stderr: "",
            code: null,
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
            killed: true,
          }),
        ),
    });
    return Effect.gen(function* () {
      const first = yield* runTerminalCommand({
        cwd: "/repo",
        command: "npm run dev",
        runId: "run-twice",
      }).pipe(Effect.forkChild);
      yield* Deferred.await(started);

      const error = yield* runTerminalCommand({
        cwd: "/repo",
        command: "ls",
        runId: "run-twice",
      }).pipe(Effect.flip);
      expect(error).toBeInstanceOf(TerminalRunCommandError);
      expect(error.detail).toBe("A command with run ID 'run-twice' is already running.");

      // The first run keeps its entry, so Stop still reaches it.
      expect(yield* stopTerminalCommand({ runId: "run-twice" })).toEqual({ found: true });
      expect(yield* Fiber.join(first)).toEqual({
        stdout: "partial\n",
        stderr: "",
        exitCode: null,
        timedOut: false,
        stopped: true,
        truncated: false,
      });
      expect(runningTerminalCommandCount()).toBe(0);
    }).pipe(Effect.provide(runner));
  });
});

describe("runTerminalCommand stop before stdin", () => {
  it.effect("returns the stopped result when the kill closes stdin before it is written", () => {
    const spawned = Deferred.makeUnsafe<void>();
    const killed = Deferred.makeUnsafe<void>();
    const handle = ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(1),
      isRunning: Effect.succeed(true),
      kill: () => Deferred.succeed(killed, undefined).pipe(Effect.asVoid),
      unref: Effect.succeed(Effect.void),
      // The child never reads stdin; once killed, its end of the pipe is gone.
      stdin: Sink.fromEffect(
        Deferred.await(killed).pipe(
          Effect.andThen(
            Effect.fail(
              PlatformError.systemError({
                _tag: "Unknown",
                module: "ChildProcess",
                method: "fromWritable(stdin)",
                cause: Object.assign(new Error("write EPIPE"), { code: "EPIPE" }),
              }),
            ),
          ),
        ),
      ),
      stdout: Stream.concat(
        Stream.encodeText(Stream.make("partial\n")),
        Stream.fromEffect(Deferred.await(killed)).pipe(Stream.drain),
      ),
      stderr: Stream.fromEffect(Deferred.await(killed)).pipe(Stream.drain),
      all: Stream.empty,
      exitCode: Deferred.await(killed).pipe(
        Effect.andThen(
          Effect.fail(
            PlatformError.systemError({
              _tag: "Unknown",
              module: "ChildProcess",
              method: "exitCode",
              description: "Process interrupted due to receipt of signal: 'SIGTERM'",
            }),
          ),
        ),
      ),
      exitStatus: Deferred.await(killed).pipe(
        Effect.as({ _tag: "Signaled" as const, signal: "SIGTERM" as const }),
      ),
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
    });
    const spawner = Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make(() => Deferred.succeed(spawned, undefined).pipe(Effect.as(handle))),
    );
    return Effect.gen(function* () {
      const run = yield* runTerminalCommand({
        cwd: "/repo",
        command: "npm run dev",
        runId: "run-before-stdin",
      }).pipe(Effect.forkChild);
      yield* Deferred.await(spawned);
      expect(yield* stopTerminalCommand({ runId: "run-before-stdin" })).toEqual({ found: true });

      expect(yield* Fiber.join(run)).toEqual({
        stdout: "partial\n",
        stderr: "",
        exitCode: null,
        timedOut: false,
        stopped: true,
        truncated: false,
      });
    }).pipe(Effect.provide(ProcessRunner.layer.pipe(Layer.provide(spawner))));
  });
});

describe("stopTerminalCommand", () => {
  it.effect("reports an unknown run ID as not found without an error", () =>
    Effect.gen(function* () {
      expect(yield* stopTerminalCommand({ runId: "never-started" })).toEqual({ found: false });
    }),
  );
});
