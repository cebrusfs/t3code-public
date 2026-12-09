import { VcsRevsetError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type * as JjProcess from "./JjProcess.ts";

const FIELD_SEPARATOR = "\x1f";
// `self.` methods only: template-aliases cannot redefine them.
const RANGE_TEMPLATE =
  'self.commit_id() ++ "\\x1f" ++ self.parents().map(|p| p.commit_id()).join(" ") ++ "\\n"';
const MAX_REVISIONS = 2_000;
// jj's virtual root commit has no Git object; diffing from it means diffing from nothing.
const JJ_ROOT_COMMIT = /^0+$/;
const GIT_EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export type JjRevsetRange =
  | { readonly kind: "empty" }
  | {
      readonly kind: "range";
      /** The commit, or empty tree, the revisions are diffed from. */
      readonly base: string;
      readonly head: string;
      readonly revisionCount: number;
    };

export type JjRevsetRangeResult =
  | JjRevsetRange
  | { readonly kind: "invalid"; readonly detail: string };

/** Reads `commit<US>parent parent…` rows into the one base-to-head diff they stand for. */
export function parseJjRevsetRange(stdout: string): JjRevsetRangeResult {
  const rows = stdout
    .split("\n")
    .filter((row) => row.length > 0)
    .map((row) => {
      const [commit = "", parents = ""] = row.split(FIELD_SEPARATOR);
      return { commit, parents: parents.split(" ").filter(Boolean) };
    });
  if (rows.length === 0) return { kind: "empty" };
  if (rows.length >= MAX_REVISIONS) {
    return { kind: "invalid", detail: `The revset matches ${MAX_REVISIONS} or more revisions.` };
  }
  const inSet = new Set(rows.map((row) => row.commit));
  const parentsInSet = new Set(rows.flatMap((row) => row.parents.filter((p) => inSet.has(p))));
  const heads = rows.filter((row) => !parentsInSet.has(row.commit));
  const roots = rows.filter((row) => row.parents.every((parent) => !inSet.has(parent)));
  if (heads.length !== 1 || roots.length !== 1) {
    return {
      kind: "invalid",
      detail: `The revset is not one connected stack (${roots.length} ${roots.length === 1 ? "root" : "roots"}, ${heads.length} ${heads.length === 1 ? "head" : "heads"}), so one diff cannot show it. Choose the revisions of one stack, such as trunk()..my-bookmark.`,
    };
  }
  const [root] = roots;
  const [head] = heads;
  if (root === undefined || head === undefined) return { kind: "empty" };
  if (rows.some((row) => row.parents.length > 1)) {
    return {
      kind: "invalid",
      detail: "The revset contains a merge. Select revisions from one linear stack.",
    };
  }
  if (JJ_ROOT_COMMIT.test(head.commit)) return { kind: "empty" };
  const parent = root.parents[0];
  return {
    kind: "range",
    base: parent === undefined || JJ_ROOT_COMMIT.test(parent) ? GIT_EMPTY_TREE : parent,
    head: head.commit,
    revisionCount: rows.length,
  };
}

/** Read the last recorded revisions without importing refs or changing the working copy. */
export const resolveJjRevsetRange = Effect.fn("JjRevsetRange.resolve")(function* (
  jj: JjProcess.JjProcess["Service"],
  cwd: string,
  revset: string,
) {
  const operation = "JjRevsetRange.resolve";
  const result = yield* jj
    .run({
      operation,
      cwd,
      ignoreWorkingCopy: true,
      args: [
        "log",
        "--no-graph",
        "--limit",
        String(MAX_REVISIONS),
        "-r",
        revset,
        "-T",
        RANGE_TEMPLATE,
      ],
      maxOutputBytes: 1024 * 1024,
    })
    .pipe(
      // jj's own words (a typo, a missing bookmark, no jj installed) are what the person needs.
      Effect.catchTags({
        VcsProcessExitError: (error) =>
          Effect.fail(new VcsRevsetError({ operation, revset, detail: error.detail })),
        VcsUnsupportedOperationError: (error) =>
          Effect.fail(new VcsRevsetError({ operation, revset, detail: error.detail })),
      }),
    );
  const range = parseJjRevsetRange(result.stdout);
  if (range.kind === "invalid") {
    return yield* new VcsRevsetError({ operation, revset, detail: range.detail });
  }
  return range;
});
