import type { ModelSelection, ScopedProjectRef } from "@t3tools/contracts";

import { readProject } from "../../state/entities";
import { readEnvironment, readEnvironmentProviders } from "../../state/environments";
import { resolveInboxModelSelectionFrom } from "./inboxModelSelection.logic";

/** `resolveInboxModelSelectionFrom` with the live state of the project's environment. */
export function resolveInboxModelSelection(projectRef: ScopedProjectRef): ModelSelection | null {
  const settings = readEnvironment(projectRef.environmentId)?.serverConfig?.settings;
  if (settings === undefined) return null;
  return resolveInboxModelSelectionFrom({
    settings,
    providers: readEnvironmentProviders(projectRef.environmentId) ?? [],
    projectId: projectRef.projectId,
    project: readProject(projectRef),
    now: Date.now(),
  });
}
