import type { VcsStatusJjCheckout } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as VcsProcess from "./VcsProcess.ts";

const FIELD_SEPARATOR = "\x1f";
// Only `self.` methods and revset operators: template- and revset-aliases cannot redefine them.
// Pushed: each bookmark matches a remote bookmark here that it tracks. jj's own `git` remote is
// the colocated repository, and an untracked bookmark counts as synced with no remote at all.
const PUSHED_TEMPLATE =
  'if(self.local_bookmarks().all(|b| b.synced() && self.remote_bookmarks().any(|r| r.name() == b.name() && r.remote() != "git" && r.tracked())), "1", "0")';
const CHECKOUT_TEMPLATE = `self.change_id().short(8) ++ "\\x1f" ++ ${PUSHED_TEMPLATE} ++ "\\x1f" ++ self.local_bookmarks().map(|b| b.name()).join("\\x1f") ++ "\\n"`;
const NEAREST_BOOKMARK_SEARCH_LIMIT = 64;

/**
 * Parses `jj log -r ::@` rows, newest first: change id, pushed flag, then bookmarks. The first row
 * is the working copy, and the first row with bookmarks is the nearest bookmarked revision.
 */
export function parseJjCheckout(stdout: string): VcsStatusJjCheckout {
  const rows = stdout
    .split("\n")
    .filter((row) => row.length > 0)
    .map((row) => row.split(FIELD_SEPARATOR).map((field) => field.trim()));
  const changeId = rows[0]?.[0] || null;
  const bookmarked = rows.find((fields) => fields.slice(2).some(Boolean));
  if (bookmarked === undefined) return { kind: "jj", changeId, bookmarks: [] };
  return {
    kind: "jj",
    changeId,
    bookmarks: bookmarked.slice(2).filter(Boolean),
    pushed: bookmarked[1] === "1",
  };
}

const UNREADABLE_CHECKOUT: VcsStatusJjCheckout = { kind: "jj", changeId: null, bookmarks: [] };

/** A secondary jj workspace points at the main one's store with a `.jj/repo` file. */
export const isJjWorkspaceFolder = Effect.fn("JjColocation.isJjWorkspaceFolder")(function* (
  folder: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fileSystem.stat(path.join(folder, ".jj", "repo")).pipe(
    Effect.map((info) => info.type === "File"),
    Effect.orElseSucceed(() => false),
  );
});

// A Git checkout can supply files named .jj. Only local metadata may configure a jj process.
export const makeJjMetadataCheck = Effect.gen(function* () {
  const process = yield* VcsProcess.VcsProcess;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return Effect.fn("JjColocation.hasLocalMetadata")(
    function* (root: string) {
      const directory = path.join(root, ".jj");
      if ((yield* fs.lstat(directory)).type !== "Directory") return false;
      const marker = (yield* fs.lstat(path.join(directory, "repo"))).type;
      if (marker !== "Directory" && marker !== "File") return false;
      const tracked = yield* process.run({
        operation: "JjColocation.checkMetadata",
        cwd: root,
        command: "git",
        args: [
          "--no-optional-locks",
          "-c",
          "core.fsmonitor=false",
          "ls-files",
          "--cached",
          "-z",
          "--",
          ".jj",
        ],
        timeoutMs: 5000,
        maxOutputBytes: 1024,
      });
      return tracked.stdout === "" && !tracked.stdoutTruncated;
    },
    Effect.orElseSucceed(() => false),
  );
});

/** Recognizes Git checkouts that Jujutsu colocates with: `.jj` beside `.git`. */
export const makeJjColocationProbe = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // `.jj/repo` is a folder in the main workspace and a pointer file in secondary ones.
  return Effect.fn("JjColocation.isColocated")(function* (rootPath: string) {
    return yield* fileSystem
      .exists(path.join(rootPath, ".jj", "repo"))
      .pipe(Effect.orElseSucceed(() => false));
  });
});

/**
 * Git still serves colocated checkouts; this only names the checkout the way jj does, so
 * clients can show it and Git workflows can stand aside.
 */
export const makeJjColocation = Effect.gen(function* () {
  const process = yield* VcsProcess.VcsProcess;
  const isColocated = yield* makeJjColocationProbe;

  const hasLocalMetadata = yield* makeJjMetadataCheck;
  const readCheckout = Effect.fn("JjColocation.readCheckout")(function* (rootPath: string) {
    if (!(yield* isColocated(rootPath))) return null;
    if (!(yield* hasLocalMetadata(rootPath))) return UNREADABLE_CHECKOUT;
    return yield* process
      .run({
        operation: "JjColocation.readCheckout",
        command: "jj",
        args: [
          // Reads must not snapshot the working copy or import Git refs behind the user's back.
          "--ignore-working-copy",
          "--no-pager",
          "--color=never",
          "log",
          "--no-graph",
          "-r",
          "::@",
          "--limit",
          String(NEAREST_BOOKMARK_SEARCH_LIMIT),
          "-T",
          CHECKOUT_TEMPLATE,
        ],
        cwd: rootPath,
        outputMode: "error",
        timeoutMs: 5_000,
        maxOutputBytes: 64 * 1024,
      })
      .pipe(
        Effect.map((result) => parseJjCheckout(result.stdout)),
        // Still a jj checkout when jj is missing or broken, so Git workflows keep standing aside.
        Effect.catch((error) =>
          Effect.logDebug("Could not read the colocated jj checkout", error).pipe(
            Effect.as(UNREADABLE_CHECKOUT),
          ),
        ),
      );
  });

  return { isColocated, readCheckout };
});

export type JjColocation = Effect.Success<typeof makeJjColocation>;
