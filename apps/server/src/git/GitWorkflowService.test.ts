import { gitManagerTestLayer } from "../../testkit/PullRequestFixtures.ts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";

import * as ServerConfig from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("GitWorkflowService", (it) => {
  it.effect("finds a name among the refs of every namespace", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ref-named-" });
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      for (const args of [
        ["init", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
        ["update-ref", "refs/remotes/upstream/feature/topic", "HEAD"],
        ["symbolic-ref", "refs/remotes/origin/alias", "refs/heads/main"],
        ["update-ref", "refs/mirror/origin/mirrored", "HEAD"],
      ]) {
        yield* driver.execute({ operation: "test.setupRepo", cwd, args });
      }
      const found = yield* Effect.forEach(
        ["main", "feature/topic", "alias", "mirrored", "t3/renamed", "feature/*"],
        (refName) => workflow.hasRefNamed({ cwd, refName }),
      );
      assert.deepEqual(found, [true, true, true, true, false, false]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        GitWorkflowService.layerGitOnly.pipe(
          Layer.provide(VcsDriverRegistry.layer),
          Layer.provideMerge(GitVcsDriver.layer),
          Layer.provideMerge(VcsProcess.layer),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-ref-named-" }).pipe(
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );

  it.effect("hands a colocated jj checkout's Git actions to jj, never to Git", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-jj-stacked-" });
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* driver.execute({ operation: "test.init", cwd, args: ["init", "-b", "main"] });
      yield* fileSystem.makeDirectory(`${cwd}/.jj/repo`, { recursive: true });
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const result = yield* workflow.runStackedAction({ actionId: "a", cwd, action: "push" });
      assert.strictEqual(result.push.branch, "pushed-with-jj");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        GitWorkflowService.layer.pipe(
          Layer.provide(
            gitManagerTestLayer({
              runStackedAction: () => Effect.die("ran a Git action in a jj checkout"),
              runJjStackedAction: (input) =>
                Effect.succeed({
                  action: input.action,
                  branch: { status: "skipped_not_requested" },
                  commit: { status: "skipped_not_requested" },
                  push: { status: "pushed", branch: "pushed-with-jj" },
                  pr: { status: "skipped_not_requested" },
                  toast: { title: "Pushed", cta: { kind: "none" } },
                }),
            }),
          ),
          Layer.provide(VcsDriverRegistry.layer),
          Layer.provideMerge(GitVcsDriver.layer),
          Layer.provideMerge(VcsProcess.layer),
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-jj-workflow-" })),
        ),
      ),
    ),
  );

  it.effect("switches and creates branches in a colocated jj checkout with jj, never Git", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-jj-refs-" });
      const driver = yield* GitVcsDriver.GitVcsDriver;
      yield* driver.execute({ operation: "test.init", cwd, args: ["init", "-b", "main"] });
      yield* fileSystem.makeDirectory(`${cwd}/.jj/repo`, { recursive: true });
      const workflow = yield* GitWorkflowService.GitWorkflowService;

      const switched = yield* workflow.switchRef({ cwd, refName: "voice-control" });
      const created = yield* workflow.createRef({ cwd, refName: "t3/new", switchRef: true });

      assert.deepStrictEqual(switched, { refName: "jj:voice-control" });
      assert.deepStrictEqual(created, { refName: "jj:t3/new" });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        GitWorkflowService.layer.pipe(
          Layer.provide(
            gitManagerTestLayer({
              switchJjRef: (_cwd, refName) => Effect.succeed({ refName: `jj:${refName}` }),
              createJjRef: (_cwd, refName) => Effect.succeed({ refName: `jj:${refName}` }),
            }),
          ),
          Layer.provide(VcsDriverRegistry.layer),
          Layer.provideMerge(GitVcsDriver.layer),
          Layer.provideMerge(VcsProcess.layer),
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-jj-workflow-" })),
        ),
      ),
    ),
  );
});
