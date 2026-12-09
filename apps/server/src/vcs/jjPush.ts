import { GitManagerError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as JjProcess from "./JjProcess.ts";

const FIELD_SEPARATOR = "\x1f";
const JJ_TIMEOUT_MS = 60_000;
// A push talks to the remote, and hooks configured for it may run.
const JJ_PUSH_TIMEOUT_MS = 5 * 60_000;
const MAX_PATCH_BYTES = 2 * 1024 * 1024;
// Only `self.` methods: template aliases cannot redefine them.
const BOOKMARKS_TEMPLATE = `self.local_bookmarks().map(|b| b.name()).join("\\x1f") ++ "\\n"`;
const TARGET_TEMPLATE = `self.commit_id() ++ "\\x1f" ++ if(self.description(), "0", "1") ++ "\\x1f" ++ if(self.conflict(), "1", "0") ++ "\\x1f" ++ self.change_id() ++ "\\n"`;

/** jj parses bookmark names; a quoted one holds any character a Git branch can. */
export function jjStringLiteral(name: string): string {
  return `"${name.replace(/[\\"]/g, "\\$&")}"`;
}

function distinctBookmarks(stdout: string): ReadonlyArray<string> {
  const names = stdout
    .split("\n")
    .flatMap((row) => row.split(FIELD_SEPARATOR))
    .map((name) => name.trim())
    .filter(Boolean);
  return [...new Set(names)];
}

/** The bookmark a pull request merges into, and the Git ref that holds it here. */
export interface JjPrBase {
  readonly bookmark: string;
  readonly ref: string;
}

export interface JjPushTarget {
  readonly bookmark: string;
  readonly commitId: string;
  readonly changeId: string;
  readonly emptyDescription: boolean;
}

/**
 * Pushing a jj bookmark and reading what a pull request for it needs. jj keeps the Git refs in
 * step, so after a push the remote-tracking branch is there for the forge's tools.
 */
export const makeJjPush = Effect.gen(function* () {
  const jj = yield* JjProcess.JjProcess;

  const run = (
    operation: string,
    cwd: string,
    args: ReadonlyArray<string>,
    options: { readonly ignoreWorkingCopy?: boolean; readonly timeoutMs?: number } = {},
  ) =>
    jj
      .run({
        operation,
        cwd,
        args,
        timeoutMs: options.timeoutMs ?? JJ_TIMEOUT_MS,
        maxOutputBytes: MAX_PATCH_BYTES,
        ...(options.ignoreWorkingCopy ? { ignoreWorkingCopy: true } : {}),
      })
      .pipe(
        Effect.mapError(
          (error) =>
            new GitManagerError({
              operation,
              cwd,
              detail:
                "detail" in error && typeof error.detail === "string"
                  ? error.detail
                  : error.message,
              cause: error,
            }),
        ),
      );

  const fail = (operation: string, cwd: string, detail: string) =>
    new GitManagerError({ operation, cwd, detail });

  /**
   * The bookmark to push: the one at the head of the thread's revset when it has one, else the
   * nearest one below the working copy, which in a thread's own jj workspace is the thread's.
   */
  const resolveBookmark = Effect.fn("JjPush.resolveBookmark")(function* (
    cwd: string,
    threadRevset: string | null,
  ) {
    const operation = "JjPush.resolveBookmark";
    const revset =
      threadRevset === null ? "heads(::@ & bookmarks())" : `heads((${threadRevset})) & bookmarks()`;
    const names = distinctBookmarks(
      (yield* run(operation, cwd, ["log", "--no-graph", "-r", revset, "-T", BOOKMARKS_TEMPLATE]))
        .stdout,
    );
    const where = threadRevset === null ? "below the working copy" : `in ${threadRevset}`;
    if (names.length === 0) {
      return yield* fail(
        operation,
        cwd,
        `There is no bookmark ${where} to push. Create one with jj bookmark create.`,
      );
    }
    if (names.length > 1) {
      return yield* fail(
        operation,
        cwd,
        `More than one bookmark is ${where}: ${names.join(", ")}. Push the one you mean with jj git push --bookmark.`,
      );
    }
    return names[0]!;
  });

  /**
   * The pull request base for a revset: the nearest bookmark below its roots, which a stack
   * such as `feature-a..feature-b` names itself. Bookmarks trunk already contains are left
   * out: a release branch cut below an older trunk commit is not the stack's parent. Null when
   * there is none or several, so the caller falls back to the base it would choose for Git.
   */
  const resolveBase = Effect.fn("JjPush.resolveBase")(function* (
    cwd: string,
    threadRevset: string,
    remote: string,
    head: string,
  ) {
    const remoteLiteral = jjStringLiteral(remote);
    const template = [
      `self.local_bookmarks().map(|b| "L" ++ b.name()).join("\x1f")`,
      `self.remote_bookmarks().filter(|r| r.remote() == ${remoteLiteral}).map(|r| "R" ++ r.name()).join("\x1f")`,
    ].join(` ++ "\x1f" ++ `);
    const stdout = (yield* run(
      "JjPush.resolveBase",
      cwd,
      [
        "log",
        "--no-graph",
        "-r",
        `heads((::(roots(${threadRevset})-) ~ ::trunk()) & (bookmarks() | remote_bookmarks(remote=exact:${remoteLiteral})))`,
        "-T",
        `${template} ++ "\n"`,
      ],
      { ignoreWorkingCopy: true },
    )).stdout;
    const entries = distinctBookmarks(stdout).map((entry) => ({
      onRemote: entry.startsWith("R"),
      name: entry.slice(1),
    }));
    const names = [...new Set(entries.map((entry) => entry.name))].filter((name) => name !== head);
    if (names.length !== 1) return null;
    const bookmark = names[0]!;
    const onRemote = entries.some((entry) => entry.onRemote && entry.name === bookmark);
    return {
      bookmark,
      ref: onRemote ? `refs/remotes/${remote}/${bookmark}` : `refs/heads/${bookmark}`,
    } satisfies JjPrBase;
  });

  /** Snapshots the working copy first, so a bookmark on it covers the latest edits. */
  const readTarget = Effect.fn("JjPush.readTarget")(function* (cwd: string, bookmark: string) {
    const operation = "JjPush.readTarget";
    const rows = (yield* run(operation, cwd, [
      "log",
      "--no-graph",
      "-r",
      `bookmarks(exact:${jjStringLiteral(bookmark)})`,
      "-T",
      TARGET_TEMPLATE,
    ])).stdout
      .split("\n")
      .filter((row) => row.length > 0)
      .map((row) => row.split(FIELD_SEPARATOR));
    const [row] = rows;
    if (row === undefined || rows.length > 1) {
      return yield* fail(
        operation,
        cwd,
        `The bookmark ${bookmark} is conflicted. Resolve it with jj bookmark set first.`,
      );
    }
    const [commitId = "", emptyDescription, conflict, changeId = ""] = row;
    if (conflict === "1") {
      return yield* fail(
        operation,
        cwd,
        `${bookmark} has conflicts. Resolve them with jj before pushing.`,
      );
    }
    return {
      bookmark,
      commitId: commitId.trim(),
      changeId,
      emptyDescription: emptyDescription === "1",
    } satisfies JjPushTarget;
  });

  const readChange = Effect.fn("JjPush.readChange")(function* (cwd: string, commitId: string) {
    const operation = "JjPush.readChange";
    const [summary, patch] = yield* Effect.all(
      [
        run(operation, cwd, ["diff", "-r", commitId, "--stat"], { ignoreWorkingCopy: true }),
        run(operation, cwd, ["diff", "-r", commitId, "--git"], { ignoreWorkingCopy: true }),
      ],
      { concurrency: 2 },
    );
    return { summary: summary.stdout, patch: patch.stdout };
  });

  const describe = Effect.fn("JjPush.describe")(function* (
    cwd: string,
    commitId: string,
    message: string,
  ) {
    yield* run("JjPush.describe", cwd, ["describe", "-r", commitId, "-m", message], {
      ignoreWorkingCopy: true,
    });
  });

  /** jj's `git.push` setting names the remote people push to, such as a fork. */
  const pushRemote = Effect.fn("JjPush.pushRemote")(function* (cwd: string) {
    return yield* run("JjPush.pushRemote", cwd, ["config", "get", "git.push"], {
      ignoreWorkingCopy: true,
    }).pipe(
      Effect.map((result) => result.stdout.trim() || null),
      Effect.orElseSucceed(() => null),
    );
  });

  const push = Effect.fn("JjPush.push")(function* (cwd: string, remote: string, bookmark: string) {
    const result = yield* run(
      "JjPush.push",
      cwd,
      [
        "git",
        "push",
        "--remote",
        `exact:${jjStringLiteral(remote)}`,
        "--bookmark",
        `exact:${jjStringLiteral(bookmark)}`,
      ],
      { timeoutMs: JJ_PUSH_TIMEOUT_MS },
    );
    return /\bNothing changed\b/.test(result.stderr)
      ? ("up_to_date" as const)
      : ("pushed" as const);
  });

  const hasLocalBookmark = (operation: string, cwd: string, name: string) =>
    run(operation, cwd, [
      "log",
      "--no-graph",
      "-r",
      `bookmarks(exact:${jjStringLiteral(name)})`,
      "-T",
      `"x"`,
    ]).pipe(Effect.map((result) => result.stdout.length > 0));

  /**
   * Git's "switch to a branch" for a jj checkout: a new change on the bookmark. A remote
   * branch is tracked first, which makes the local bookmark Git would have made.
   */
  const switchTo = Effect.fn("JjPush.switchTo")(function* (cwd: string, refName: string) {
    const operation = "JjPush.switchTo";
    let bookmark = refName;
    if (!(yield* hasLocalBookmark(operation, cwd, refName))) {
      const remotes = (yield* run(operation, cwd, ["git", "remote", "list"], {
        ignoreWorkingCopy: true,
      })).stdout
        .split("\n")
        .map((line) => line.split(/\s+/)[0] ?? "")
        .filter(Boolean);
      const remote = remotes.find((name) => refName.startsWith(`${name}/`));
      if (remote === undefined) {
        return yield* fail(operation, cwd, `There is no bookmark named ${refName}.`);
      }
      bookmark = refName.slice(remote.length + 1);
      if (!(yield* hasLocalBookmark(operation, cwd, bookmark))) {
        yield* run(operation, cwd, [
          "bookmark",
          "track",
          `${jjStringLiteral(bookmark)}@${jjStringLiteral(remote)}`,
        ]);
      }
    }
    yield* run(operation, cwd, ["new", `bookmarks(exact:${jjStringLiteral(bookmark)})`]);
    return bookmark;
  });

  /** On the working-copy change, so it follows the edits made there, as in a thread's workspace. */
  const createBookmark = Effect.fn("JjPush.createBookmark")(function* (cwd: string, name: string) {
    yield* run("JjPush.createBookmark", cwd, [
      "bookmark",
      "create",
      "-r",
      "@",
      "--",
      jjStringLiteral(name),
    ]);
    return name;
  });

  return {
    switchTo,
    createBookmark,
    resolveBookmark,
    resolveBase,
    readTarget,
    readChange,
    describe,
    pushRemote,
    push,
  };
});

export type JjPush = Effect.Success<typeof makeJjPush>;
