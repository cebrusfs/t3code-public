import type { ModelSelection, ProjectId, ServerProvider, ServerSettings } from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";

import {
  providerInstanceEntriesFor,
  resolveProjectDefaultProviderModelSelection,
} from "../../providerInstances";

type InboxProject = NonNullable<Parameters<typeof resolveProjectSettings>[2]>;

/**
 * The model of a new inbox thread. The configured default counts only if the project enables
 * its provider; else the project's first usable provider default, then the usage-limit
 * fallback. No sticky composer model: the inbox is not a draft. Null if nothing is usable.
 */
export function resolveInboxModelSelectionFrom(input: {
  readonly settings: ServerSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly projectId: ProjectId;
  readonly project: InboxProject | null;
  readonly now: number;
}): ModelSelection | null {
  const { settings, providers, projectId } = input;
  const entries = providerInstanceEntriesFor(providers, settings, projectId);
  const usable = (selection: ModelSelection | null): selection is ModelSelection =>
    selection !== null &&
    entries.some(
      (entry) => entry.instanceId === selection.instanceId && entry.enabled && entry.isAvailable,
    );
  const configured = resolveProjectSettings(settings, projectId, input.project ?? undefined)
    .settings.defaultModelSelection;
  const defaultSelection = usable(configured)
    ? configured
    : resolveProjectDefaultProviderModelSelection(providers, settings, projectId);
  return resolveNewThreadModelSelection({
    defaultSelection,
    fallbackSelection: settings.fallbackModelSelection ?? null,
    providers,
    settings,
    projectId,
    now: input.now,
  }).selection;
}
