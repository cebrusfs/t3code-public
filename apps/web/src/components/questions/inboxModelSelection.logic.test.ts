import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveInboxModelSelectionFrom } from "./inboxModelSelection.logic";

const PROJECT = ProjectId.make("website");
const NOW = Date.UTC(2026, 11, 3, 9, 0);

function provider(instanceId: string, models: ReadonlyArray<string>, available = true) {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(instanceId),
    enabled: true,
    installed: true,
    ...(available ? {} : { availability: "unavailable" }),
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-01T00:00:00.000Z",
    models: models.map((slug, index) => ({
      slug,
      name: slug,
      isCustom: false,
      ...(index === 0 ? { isDefault: true } : {}),
      capabilities: {},
    })),
    slashCommands: [],
    skills: [],
  } as ServerProvider;
}

const PROVIDERS = [
  provider("codex", ["gpt-6", "gpt-6-mini"]),
  provider("claudeAgent", ["claude-opus-5-5", "claude-haiku-5-5"]),
];

function settings(fields: Partial<ServerSettings> = {}): ServerSettings {
  return { ...DEFAULT_SERVER_SETTINGS, ...fields };
}

const codexOff: Partial<ServerSettings> = {
  projectSettingsOverrides: {
    [PROJECT]: { providerInstances: { [ProviderInstanceId.make("codex")]: { enabled: false } } },
  },
};

function resolve(
  serverSettings: ServerSettings,
  providers: ReadonlyArray<ServerProvider> = PROVIDERS,
) {
  return resolveInboxModelSelectionFrom({
    settings: serverSettings,
    providers,
    projectId: PROJECT,
    project: null,
    now: NOW,
  });
}

describe("resolveInboxModelSelectionFrom", () => {
  it("uses the configured default model", () => {
    expect(
      resolve(
        settings({
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-haiku-5-5",
          },
        }),
      ),
    ).toEqual({ instanceId: "claudeAgent", model: "claude-haiku-5-5" });
  });

  it("uses the first provider's default model when no default is set", () => {
    expect(resolve(settings())).toEqual({ instanceId: "codex", model: "gpt-6" });
  });

  it("skips a default model whose provider the project disables", () => {
    expect(
      resolve(
        settings({
          ...codexOff,
          defaultModelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6" },
        }),
      ),
    ).toEqual({ instanceId: "claudeAgent", model: "claude-opus-5-5" });
  });

  it("skips the first provider when the project disables it", () => {
    expect(resolve(settings(codexOff))).toEqual({
      instanceId: "claudeAgent",
      model: "claude-opus-5-5",
    });
  });

  it("is null when no provider is usable", () => {
    expect(
      resolve(settings(codexOff), [
        provider("codex", ["gpt-6"]),
        provider("claudeAgent", ["claude-opus-5-5"], false),
      ]),
    ).toBeNull();
  });
});
