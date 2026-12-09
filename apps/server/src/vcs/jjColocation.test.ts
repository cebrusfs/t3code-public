// oxlint-disable effecttsgo/node-builtin-import -- Runs the real jj and git against a temporary repository.
import * as NodeChildProcess from "node:child_process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { makeJjColocation, makeJjMetadataCheck, parseJjCheckout } from "./jjColocation.ts";
import * as VcsProcess from "./VcsProcess.ts";

const jjAvailable = NodeChildProcess.spawnSync("jj", ["--version"]).status === 0;

function run(cwd: string, command: string, args: ReadonlyArray<string>): string {
  const result = NodeChildProcess.spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, JJ_USER: "t", JJ_EMAIL: "t@t" },
  });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

describe("parseJjCheckout", () => {
  it("names the working copy and the nearest bookmarked revision", () => {
    expect(
      parseJjCheckout(
        "kmzxknvu\x1f0\x1f\nlmpovnmr\x1f1\x1fvoice\x1fstack\nrkrzzpsz\x1f1\x1fmain\n",
      ),
    ).toEqual({
      kind: "jj",
      changeId: "kmzxknvu",
      bookmarks: ["voice", "stack"],
      pushed: true,
    });
  });

  it("prefers bookmarks on the working copy itself", () => {
    expect(
      parseJjCheckout("pnmtsoxx\x1f0\x1fjj-support\nkmzxknvu\x1f1\x1fmegamerge\n").bookmarks,
    ).toEqual(["jj-support"]);
  });

  it("reports no bookmarks when none are near, and no change when jj printed nothing", () => {
    expect(parseJjCheckout("pnmtsoxx\x1f0\x1f\nzzzzzzzz\x1f1\x1f\n")).toEqual({
      kind: "jj",
      changeId: "pnmtsoxx",
      bookmarks: [],
    });
    expect(parseJjCheckout("")).toEqual({ kind: "jj", changeId: null, bookmarks: [] });
  });
});

it.layer(
  Layer.mergeAll(NodeServices.layer, VcsProcess.layer.pipe(Layer.provide(NodeServices.layer))),
)("makeJjColocation", (it) => {
  it.effect("reads nothing from a Git checkout jj does not colocate with", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-jj-none-" });
      run(cwd, "git", ["init", "-q"]);
      const jj = yield* makeJjColocation;
      expect(yield* jj.readCheckout(cwd)).toBeNull();
      yield* fileSystem.makeDirectory(`${cwd}/.jj/repo`, { recursive: true });
      yield* fileSystem.writeFileString(`${cwd}/.jj/repo/config.toml`, "");
      run(cwd, "git", ["add", "-f", ".jj"]);
      const local = yield* makeJjMetadataCheck;
      expect(yield* local(cwd)).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect.skipIf(!jjAvailable)(
    "reads the working-copy change and nearest bookmarks despite user template aliases",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-jj-colocated-" });
        run(cwd, "git", ["init", "-q", "-b", "main"]);
        run(cwd, "jj", ["git", "init", "--colocate"]);
        run(cwd, "jj", ["config", "set", "--repo", "template-aliases.change_id", '"hijacked"']);
        yield* fileSystem.writeFileString(`${cwd}/a.txt`, "a\n");
        run(cwd, "jj", ["commit", "-m", "one"]);
        run(cwd, "jj", ["bookmark", "create", "feature", "-r", "@-"]);
        const changeId = run(cwd, "jj", [
          "log",
          "--no-graph",
          "-r",
          "@",
          "-T",
          "self.change_id().short(8)",
        ]);

        const jj = yield* makeJjColocation;
        expect(yield* jj.readCheckout(cwd)).toEqual({
          kind: "jj",
          changeId,
          bookmarks: ["feature"],
          pushed: false,
        });

        // Pushed once the remote holds the bookmark where it is, and no longer after it moves.
        const remote = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-jj-remote-" });
        run(remote, "git", ["init", "-q", "--bare"]);
        run(cwd, "jj", ["git", "remote", "add", "origin", remote]);
        run(cwd, "jj", ["git", "push", "--remote", "origin", "--bookmark", "feature"]);
        expect((yield* jj.readCheckout(cwd))?.pushed).toBe(true);
        yield* fileSystem.writeFileString(`${cwd}/b.txt`, "b\n");
        run(cwd, "jj", ["commit", "-m", "two"]);
        run(cwd, "jj", ["bookmark", "set", "feature", "-r", "@-"]);
        expect((yield* jj.readCheckout(cwd))?.pushed).toBe(false);
      }).pipe(Effect.scoped),
  );
});
