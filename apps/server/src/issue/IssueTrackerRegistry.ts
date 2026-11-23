import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { IssueTrackerKind, SourceControlProviderKind } from "@t3tools/contracts";
import {
  isStandaloneIssueTracker,
  isWorkspaceIssueTracker,
  type IssueTrackerApi,
  type StandaloneIssueTrackerApi,
  type WorkspaceIssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";

import * as BuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as IssueTrackerHostLive from "./IssueTrackerHostLive.ts";

export class IssueTrackerRegistry extends Context.Service<
  IssueTrackerRegistry,
  {
    /** Null for a kind with no implementation, which the service reports as unsupported. */
    readonly get: (kind: IssueTrackerKind) => Effect.Effect<IssueTrackerApi | null>;
    /** The trackers a user connects with a credential of their own, in registration order. */
    readonly standalone: Effect.Effect<ReadonlyArray<StandaloneIssueTrackerApi>>;
    readonly standaloneKinds: ReadonlyArray<IssueTrackerKind>;
    /** The trackers kept in a project's own files, offered wherever a project root holds one. */
    readonly workspace: Effect.Effect<ReadonlyArray<WorkspaceIssueTrackerApi>>;
  }
>()("t3/issue/IssueTrackerRegistry") {}

/** Exported for tests, which stand a registry up from trackers they supply themselves. */
export function fromTrackers(
  trackers: ReadonlyArray<IssueTrackerApi>,
): IssueTrackerRegistry["Service"] {
  const byKind = new Map(trackers.map((tracker) => [tracker.kind, tracker]));
  return {
    get: (kind) => Effect.succeed(byKind.get(kind) ?? null),
    standalone: Effect.succeed(trackers.filter(isStandaloneIssueTracker)),
    standaloneKinds: trackers.filter(isStandaloneIssueTracker).map((tracker) => tracker.kind),
    workspace: Effect.succeed(trackers.filter(isWorkspaceIssueTracker)),
  };
}

/** Trackers that are not a git host's own. Each signs requests with a credential from Settings. */
const STANDALONE_TRACKERS = new Map([
  [IssueTrackerKind.make("linear"), () => import("@t3tools/issue-tracker-linear/server/driver")],
  [IssueTrackerKind.make("jira"), () => import("@t3tools/issue-tracker-jira/server/driver")],
]);

/** Trackers kept in the project's own files. Each needs no credential. */
const WORKSPACE_TRACKERS = new Map([
  [IssueTrackerKind.make("tk"), () => import("@t3tools/issue-tracker-tk/server/TkIssueTracker")],
]);

const make = Effect.gen(function* () {
  const drivers = yield* BuiltInDrivers.SourceControlDrivers;
  const standaloneKinds = [...STANDALONE_TRACKERS.keys()];
  const trackers = yield* Cache.makeWith(
    (kind: IssueTrackerKind) =>
      Effect.promise(STANDALONE_TRACKERS.get(kind)!).pipe(Effect.flatMap((module) => module.make)),
    {
      capacity: Number.POSITIVE_INFINITY,
      // A failed import is retried by the next request instead of lasting until restart.
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
    },
  );
  const workspaceTrackers = yield* Cache.makeWith(
    (kind: IssueTrackerKind) =>
      Effect.promise(WORKSPACE_TRACKERS.get(kind)!).pipe(Effect.flatMap((module) => module.make)),
    {
      capacity: Number.POSITIVE_INFINITY,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
    },
  );
  return IssueTrackerRegistry.of({
    get: Effect.fn("IssueTrackerRegistry.get")((kind) => {
      if (STANDALONE_TRACKERS.has(kind)) return Cache.get(trackers, kind);
      if (WORKSPACE_TRACKERS.has(kind)) return Cache.get(workspaceTrackers, kind);
      return drivers
        .get(SourceControlProviderKind.make(kind))
        .pipe(Effect.map((instance) => instance?.issues ?? null));
    }),
    standalone: Effect.forEach(standaloneKinds, (kind) => Cache.get(trackers, kind)),
    standaloneKinds,
    workspace: Effect.forEach([...WORKSPACE_TRACKERS.keys()], (kind) =>
      Cache.get(workspaceTrackers, kind),
    ),
  });
});

export const layer = Layer.effect(IssueTrackerRegistry, make).pipe(
  Layer.provide(Layer.merge(BuiltInDrivers.layer, IssueTrackerHostLive.layer)),
);
