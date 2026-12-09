import { GitCommandError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type * as GitVcsDriver from "./GitVcsDriver.ts";
import * as JjProcess from "./JjProcess.ts";
import { isJjWorkspaceFolder, makeJjColocationProbe } from "./jjColocation.ts";
import { jjStringLiteral } from "./jjPush.ts";

const JJ_TIMEOUT_MS = 5 * 60_000;
// Require the version that fixes concurrent index updates in colocated workspaces.
const JJ_WORKSPACE_MIN_VERSION = [0, 47] as const;

export const makeWorktreeCommands = Effect.gen(function* () {
  const jj = yield* JjProcess.JjProcess;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const isJjColocated = yield* makeJjColocationProbe;

  const failure = (operation: string, cwd: string, command: string, detail: string) =>
    new GitCommandError({ operation, command, cwd, detail });

  const isJjWorkspace = (folder: string) =>
    isJjWorkspaceFolder(folder).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  const runJj = (operation: string, cwd: string, args: ReadonlyArray<string>) =>
    jj
      .run({ operation, cwd, args, timeoutMs: JJ_TIMEOUT_MS })
      .pipe(
        Effect.mapError((error) =>
          failure(
            operation,
            cwd,
            `jj ${args[0] ?? ""} ${args[1] ?? ""}`.trim(),
            "detail" in error && typeof error.detail === "string" ? error.detail : error.message,
          ),
        ),
      );

  /** jj names workspaces, and an earlier workspace at this folder may not have been forgotten. */
  const freeWorkspaceName = Effect.fn("WorktreeCommands.freeWorkspaceName")(function* (
    cwd: string,
    preferred: string,
  ) {
    const listed = yield* runJj("WorktreeCommands.listWorkspaces", cwd, [
      "workspace",
      "list",
      "-T",
      'self.name() ++ "\\n"',
    ]);
    const taken = new Set(listed.stdout.split("\n").map((name) => name.trim()));
    let name = preferred;
    for (let suffix = 2; taken.has(name); suffix++) name = `${preferred}-${suffix}`;
    return name;
  });

  /** Git resolves the ref: a Git ref name can read as a jj revset expression. */
  const resolveCommit = (
    execute: GitVcsDriver.GitVcsDriver["Service"]["execute"],
    cwd: string,
    refName: string,
  ) =>
    execute({
      operation: "WorktreeCommands.resolveCommit",
      cwd,
      args: ["rev-parse", "--verify", "--end-of-options", `${refName}^{commit}`],
    }).pipe(Effect.map((result) => result.stdout.trim()));

  // A project can be a package folder inside the repository; `.jj` sits at its root.
  const repositoryRoot = (execute: GitVcsDriver.GitVcsDriver["Service"]["execute"], cwd: string) =>
    execute({
      operation: "WorktreeCommands.repositoryRoot",
      cwd,
      args: ["rev-parse", "--show-toplevel"],
    }).pipe(
      Effect.map((result) => result.stdout.trim() || cwd),
      Effect.orElseSucceed(() => cwd),
    );

  const isLocalBranch = (
    execute: GitVcsDriver.GitVcsDriver["Service"]["execute"],
    cwd: string,
    refName: string,
  ) =>
    execute({
      operation: "WorktreeCommands.isLocalBranch",
      cwd,
      args: ["show-ref", "--verify", "--quiet", `refs/heads/${refName}`],
      allowNonZeroExit: true,
    }).pipe(
      Effect.map((result) => result.exitCode === 0),
      Effect.orElseSucceed(() => false),
    );

  /**
   * A worktree's branch moves with its commits; in jj that is a bookmark on the working-copy
   * commit, which follows every rewrite of it.
   */
  const followBranch = Effect.fn("WorktreeCommands.followBranch")(function* (
    execute: GitVcsDriver.GitVcsDriver["Service"]["execute"],
    input: GitVcsDriver.AddWorktreeInput,
    workspacePath: string,
  ) {
    if (!input.newBranch || !(yield* isJjWorkspace(workspacePath))) return;
    if (!(yield* isLocalBranch(execute, input.cwd, input.refName))) return;
    yield* runJj("WorktreeCommands.followBranch", workspacePath, [
      "bookmark",
      "set",
      "-r",
      "@",
      "--",
      jjStringLiteral(input.refName),
    ]).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not move the worktree's bookmark to its jj working copy", {
          cause,
        }),
      ),
    );
  });

  const addJjWorkspace = Effect.fn("WorktreeCommands.addJjWorkspace")(function* (
    execute: GitVcsDriver.GitVcsDriver["Service"]["execute"],
    input: GitVcsDriver.AddWorktreeInput,
  ) {
    const commit = yield* resolveCommit(execute, input.cwd, input.refName);
    const name = yield* freeWorkspaceName(input.cwd, path.basename(input.path));
    yield* fileSystem
      .makeDirectory(path.dirname(input.path), { recursive: true })
      .pipe(
        Effect.mapError((cause) =>
          failure(
            "WorktreeCommands.addJjWorkspace",
            input.cwd,
            "jj workspace add",
            `Could not create ${path.dirname(input.path)}: ${cause.message}`,
          ),
        ),
      );
    yield* runJj("WorktreeCommands.addJjWorkspace", input.cwd, [
      "workspace",
      "add",
      "--colocate",
      "--name",
      name,
      "-r",
      commit,
      "--",
      input.path,
    ]);
    return input.path;
  });

  /** Replaces `git worktree add` where it should be, or undefined to keep Git's own. */
  const addWorktree = Effect.fn("WorktreeCommands.addWorktree")(function* (
    execute: GitVcsDriver.GitVcsDriver["Service"]["execute"],
    cwd: string,
  ) {
    if (!(yield* isJjColocated(yield* repositoryRoot(execute, cwd)))) return undefined;
    const available = yield* jj.availability;
    if (
      available.status !== "available" ||
      !JjProcess.isSupportedJjVersion(available.version, JJ_WORKSPACE_MIN_VERSION)
    ) {
      yield* Effect.logInfo(
        "Making a Git worktree: jj workspaces need jj 0.47 or newer on this server",
        { jj: available },
      );
      return undefined;
    }
    return (input: GitVcsDriver.AddWorktreeInput) =>
      addJjWorkspace(execute, input).pipe(
        Effect.tap((workspacePath) => followBranch(execute, input, workspacePath)),
      );
  });

  /**
   * Renames with jj in a jj checkout. `git branch -m` under jj leaves a conflicted bookmark on the
   * working copy and the new name on its previous commit. Undefined keeps Git's rename.
   */
  const renameRef = Effect.fn("WorktreeCommands.renameRef")(function* (
    execute: GitVcsDriver.GitVcsDriver["Service"]["execute"],
    cwd: string,
  ) {
    if (!(yield* isJjColocated(yield* repositoryRoot(execute, cwd)))) return undefined;
    return (input: {
      readonly cwd: string;
      readonly oldBranch: string;
      readonly newBranch: string;
    }) =>
      runJj("WorktreeCommands.renameBookmark", input.cwd, [
        "bookmark",
        "rename",
        "--",
        jjStringLiteral(input.oldBranch),
        jjStringLiteral(input.newBranch),
      ]).pipe(Effect.asVoid);
  });

  return { addWorktree, renameRef };
});

export type WorktreeCommands = Effect.Success<typeof makeWorktreeCommands>;
