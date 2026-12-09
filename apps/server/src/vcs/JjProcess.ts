import {
  VcsProcessExitError,
  VcsUnsupportedOperationError,
  type VcsError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import { makeJjMetadataCheck } from "./jjColocation.ts";
import * as VcsProcess from "./VcsProcess.ts";

/** Oldest jj whose templates, revsets and flags T3 Code has been run against. */
const JJ_MIN_VERSION = [0, 46] as const;

export type JjAvailability =
  | { readonly status: "available"; readonly version: string }
  | { readonly status: "missing" }
  | { readonly status: "unsupported"; readonly version: string }
  | { readonly status: "broken"; readonly detail: string };

export interface JjRunInput {
  readonly operation: string;
  readonly cwd: string;
  readonly args: ReadonlyArray<string>;
  /** For pure reads: no working-copy snapshot and no Git import. */
  readonly ignoreWorkingCopy?: boolean;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
}

/**
 * A colocated repository imports Git refs on any command that snapshots, and by default abandons
 * commits a ref moved away from. That belongs to the user's own jj runs, never to T3 Code's.
 */
const JJ_GLOBAL_ARGS = [
  "--no-pager",
  "--color=never",
  "--config",
  "git.abandon-unreachable-commits=false",
] as const;
const AVAILABILITY_TTL = Duration.seconds(30);
const MAX_ERROR_DETAIL_CHARS = 400;

export function parseJjVersion(output: string): string | null {
  return /\bjj\s+(\d+\.\d+(?:\.\d+)?)/.exec(output)?.[1] ?? null;
}

export function isSupportedJjVersion(
  version: string,
  [minMajor, minMinor]: readonly [number, number] = JJ_MIN_VERSION,
): boolean {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return major > minMajor || (major === minMajor && minor >= minMinor);
}

/** jj's own diagnosis (`Error: …` and its `Caused by`), which a person typing a revset needs. */
export function jjErrorDetail(stderr: string): string {
  const lines = stderr
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0 && !line.startsWith("Hint:"));
  const detail = lines.join("\n").trim() || "jj exited with an error.";
  return detail.length > MAX_ERROR_DETAIL_CHARS
    ? `${detail.slice(0, MAX_ERROR_DETAIL_CHARS)}…`
    : detail;
}

function availabilityDetail(availability: JjAvailability): string | null {
  switch (availability.status) {
    case "available":
      return null;
    case "missing":
      return "Jujutsu (jj) is not installed on this server.";
    case "unsupported":
      return `jj ${availability.version} is older than ${JJ_MIN_VERSION.join(".")}, the oldest T3 Code supports.`;
    case "broken":
      return `jj could not run: ${availability.detail}`;
  }
}

export class JjProcess extends Context.Service<
  JjProcess,
  {
    readonly availability: Effect.Effect<JjAvailability>;
    readonly run: (input: JjRunInput) => Effect.Effect<VcsProcess.VcsProcessOutput, VcsError>;
  }
>()("t3/vcs/JjProcess") {}

/** @public */
export const make = Effect.gen(function* () {
  const process = yield* VcsProcess.VcsProcess;
  const config = yield* ServerConfig.ServerConfig;
  const hasLocalMetadata = yield* makeJjMetadataCheck;

  // Probed in the server's own state folder: inside a repository, its config could change the answer.
  const probe = process
    .run({
      operation: "JjProcess.availability",
      command: "jj",
      args: ["--version"],
      cwd: config.stateDir,
      allowNonZeroExit: true,
      timeoutMs: 5_000,
      maxOutputBytes: 8_000,
    })
    .pipe(
      Effect.map((result): JjAvailability => {
        if (result.exitCode !== 0) {
          return { status: "broken", detail: jjErrorDetail(result.stderr) };
        }
        const version = parseJjVersion(result.stdout);
        if (version === null) {
          return { status: "broken", detail: `Unrecognized version: ${result.stdout.trim()}` };
        }
        return isSupportedJjVersion(version)
          ? { status: "available", version }
          : { status: "unsupported", version };
      }),
      Effect.catchTags({
        VcsProcessSpawnError: () => Effect.succeed<JjAvailability>({ status: "missing" }),
      }),
      Effect.catch((error) =>
        Effect.succeed<JjAvailability>({ status: "broken", detail: error.message }),
      ),
    );
  // Short-lived, so installing or upgrading jj shows up without restarting the server.
  const availability = yield* Effect.cachedWithTTL(probe, AVAILABILITY_TTL);

  const run = Effect.fn("JjProcess.run")(function* (input: JjRunInput) {
    const available = yield* availability;
    const unavailable = availabilityDetail(available);
    if (unavailable !== null) {
      return yield* new VcsUnsupportedOperationError({
        operation: input.operation,
        kind: "jj",
        detail: unavailable,
      });
    }
    const root = yield* process
      .run({
        operation: input.operation,
        command: "git",
        cwd: input.cwd,
        args: ["rev-parse", "--show-toplevel"],
        timeoutMs: 5000,
      })
      .pipe(Effect.map((result) => result.stdout.replace(/\r?\n$/, "")));
    if (!root || !(yield* hasLocalMetadata(root))) {
      return yield* new VcsUnsupportedOperationError({
        operation: input.operation,
        kind: "jj",
        detail: "This checkout has no local Jujutsu metadata.",
      });
    }
    const args = [
      ...JJ_GLOBAL_ARGS,
      ...(input.ignoreWorkingCopy ? ["--ignore-working-copy"] : []),
      ...input.args,
    ];
    const result = yield* process.run({
      operation: input.operation,
      command: "jj",
      args,
      cwd: root,
      outputMode: "error",
      allowNonZeroExit: true,
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      ...(input.maxOutputBytes === undefined ? {} : { maxOutputBytes: input.maxOutputBytes }),
    });
    if (result.exitCode !== 0) {
      return yield* new VcsProcessExitError({
        operation: input.operation,
        command: "jj",
        cwd: input.cwd,
        argumentCount: args.length,
        exitCode: result.exitCode ?? -1,
        detail: jjErrorDetail(result.stderr),
        failureKind: "command-failed",
      });
    }
    return result;
  });

  return JjProcess.of({ availability, run });
});

export const layer = Layer.effect(JjProcess, make);
