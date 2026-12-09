// oxlint-disable effecttsgo/node-builtin-import -- Runs the real jj and git against a temporary repository.
import * as NodeChildProcess from "node:child_process";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import * as JjProcess from "./JjProcess.ts";
import { parseJjRevsetRange, resolveJjRevsetRange } from "./jjRevsetRange.ts";
import * as VcsProcess from "./VcsProcess.ts";

const jjAvailable = NodeChildProcess.spawnSync("jj", ["--version"]).status === 0;
const row = (commit: string, ...parents: string[]) => `${commit}\x1f${parents.join(" ")}\n`;

function run(cwd: string, command: string, args: ReadonlyArray<string>): string {
  const result = NodeChildProcess.spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, JJ_USER: "t", JJ_EMAIL: "t@t" },
  });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

describe("parseJjRevsetRange", () => {
  it("diffs a stack from its root's parent to its head", () => {
    expect(parseJjRevsetRange(row("c3", "c2") + row("c2", "c1") + row("c1", "trunk"))).toEqual({
      kind: "range",
      base: "trunk",
      head: "c3",
      revisionCount: 3,
    });
  });

  it("diffs a stack that starts at jj's root commit from the empty tree", () => {
    expect(parseJjRevsetRange(row("c1", "0".repeat(40)))).toMatchObject({
      base: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
      head: "c1",
    });
  });

  it("names an empty revset and refuses ranges one diff cannot show", () => {
    expect(parseJjRevsetRange("")).toEqual({ kind: "empty" });
    expect(parseJjRevsetRange(row("a", "trunk") + row("b", "trunk")).kind).toBe("invalid");
    expect(parseJjRevsetRange(row("c", "a") + row("a", "trunk"))).toMatchObject({ head: "c" });
    expect(parseJjRevsetRange(row("c", "b") + row("a", "trunk")).kind).toBe("invalid");
    expect(parseJjRevsetRange(row("m", "a", "b")).kind).toBe("invalid");
  });
});

describe("JjProcess helpers", () => {
  it("reads the version and the oldest supported release", () => {
    expect(JjProcess.parseJjVersion("jj 0.47.1-abcdef\n")).toBe("0.47.1");
    expect(JjProcess.parseJjVersion("jujutsu")).toBeNull();
    expect(JjProcess.isSupportedJjVersion("0.47.1")).toBe(true);
    expect(JjProcess.isSupportedJjVersion("1.0.0")).toBe(true);
    expect(JjProcess.isSupportedJjVersion("0.45.0")).toBe(false);
  });

  it("keeps jj's own error and drops its hints", () => {
    expect(
      JjProcess.jjErrorDetail("Error: Revision `nope` doesn't exist\nHint: Did you mean `main`?\n"),
    ).toBe("Error: Revision `nope` doesn't exist");
  });
});

const layer = Layer.mergeAll(GitVcsDriver.layer, JjProcess.layer).pipe(
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-jj-revset-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.layer(layer)("revset review", (it) => {
  it.effect.skipIf(!jjAvailable)(
    "shows a thread's stack below a megamerge, including the working copy as it is now",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-jj-megamerge-" });
        run(cwd, "git", ["init", "-q", "-b", "main"]);
        run(cwd, "jj", ["git", "init", "--colocate"]);
        yield* fileSystem.writeFileString(`${cwd}/base.txt`, "base\n");
        run(cwd, "jj", ["commit", "-m", "base"]);
        run(cwd, "jj", ["bookmark", "create", "trunk", "-r", "@-"]);
        // Two stacks on trunk, merged; the thread's revset names only its own stack.
        yield* fileSystem.writeFileString(`${cwd}/mine.txt`, "mine\n");
        run(cwd, "jj", ["describe", "-m", "mine"]);
        run(cwd, "jj", ["bookmark", "create", "mine", "-r", "@"]);
        run(cwd, "jj", ["new", "trunk", "-m", "theirs"]);
        yield* fileSystem.writeFileString(`${cwd}/theirs.txt`, "theirs\n");
        run(cwd, "jj", ["new", "mine", "@", "-m", "megamerge"]);
        run(cwd, "jj", ["new"]);
        // Work made on top of the megamerge, then squashed into the thread's own change.
        yield* fileSystem.writeFileString(`${cwd}/mine.txt`, "mine, edited\n");
        run(cwd, "jj", ["squash", "--into", "mine", "mine.txt"]);

        const jj = yield* JjProcess.JjProcess;
        const git = yield* GitVcsDriver.GitVcsDriver;
        const before = run(cwd, "jj", [
          "--ignore-working-copy",
          "op",
          "log",
          "-n",
          "1",
          "-T",
          "id",
        ]);
        yield* fileSystem.writeFileString(`${cwd}/unrecorded.txt`, "pending");
        const range = yield* resolveJjRevsetRange(jj, cwd, "trunk..mine");
        expect(run(cwd, "jj", ["--ignore-working-copy", "op", "log", "-n", "1", "-T", "id"])).toBe(
          before,
        );
        expect(range).toMatchObject({ kind: "range", revisionCount: 1 });
        if (range.kind !== "range") return;
        expect(range.base).toBe(run(cwd, "git", ["rev-parse", "trunk"]));
        const preview = yield* git.getReviewDiffPreview(
          { cwd },
          { base: range.base, head: range.head, title: "Revset trunk..mine" },
        );
        const [source] = preview.sources;
        expect(source).toMatchObject({ kind: "revset", title: "Revset trunk..mine" });
        expect(source?.files?.map((file) => file.path)).toEqual(["mine.txt"]);
        expect(source?.diff).toContain("+mine, edited");

        const contents = yield* git.getReviewDiffFileContents({
          cwd,
          sourceKind: "revset",
          changeType: "new",
          baseRef: source?.baseRef ?? null,
          headRef: source?.headRef ?? null,
          oldPath: "mine.txt",
          newPath: "mine.txt",
        });
        expect(contents).toEqual({ oldContents: "", newContents: "mine, edited\n" });

        // The Changes view reads each file's patch on its own, under the same range.
        const filePatch = yield* git.getReviewDiffPreview(
          {
            cwd,
            revset: "trunk..mine",
            file: { path: "mine.txt", previousPath: null, sourceKind: "revset" },
          },
          { base: range.base, head: range.head, title: "Revset trunk..mine" },
        );
        expect(filePatch.sources[0]?.diff).toContain("+mine, edited");
        expect(filePatch.sources[0]?.files?.map((file) => file.path)).toEqual(["mine.txt"]);

        const error = yield* Effect.flip(resolveJjRevsetRange(jj, cwd, "nope"));
        expect(error).toMatchObject({ _tag: "VcsRevsetError", revset: "nope" });
        expect(error.message).toMatch(/^Error: Revision `nope` doesn't exist/);
        // From trunk to the megamerge spans both stacks: a message for people, not for logs.
        const megamerge = yield* Effect.flip(resolveJjRevsetRange(jj, cwd, "trunk..@-"));
        expect(megamerge.message).toMatch(
          /^The revset is not one connected stack \(2 roots, 1 head\)/,
        );
      }).pipe(Effect.scoped),
  );
});
