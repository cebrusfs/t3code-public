import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, WebPushLabels } from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import type { AtomRegistry } from "effect/reactivity";
import { getMessages, msg, type M } from "gt-react";

import { primaryEnvironmentIdAtom } from "./state/primaryEnvironment";
import { serverEnvironment } from "./state/server";

const SERVICE_WORKER_URL = "/push-sw.js";

/** The environment whose server pushes this browser's alerts, once push is on. */
let pushEnvironmentId: EnvironmentId | null = null;

/** The server sends these alerts while push is on, so the page does not show them twice. */
export function webPushCoversEnvironment(environmentId: EnvironmentId): boolean {
  return pushEnvironmentId === environmentId;
}

/** Push needs a browser over HTTPS; the desktop app shows its own system alerts. */
export function isWebPushSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    window.isSecureContext &&
    window.desktopBridge === undefined &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    typeof Notification !== "undefined"
  );
}

function pushLabels(m: M): WebPushLabels {
  return {
    completed: m(msg("Thread completed")),
    failed: m(msg("Thread failed")),
    approval: m(msg("Approval needed")),
    input: m(msg("Input needed")),
  };
}

function base64UrlBytes(value: string): Uint8Array<ArrayBuffer> {
  const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function sameKey(key: ArrayBuffer | null | undefined, expected: Uint8Array): boolean {
  if (key === null || key === undefined || key.byteLength !== expected.byteLength) return false;
  const bytes = new Uint8Array(key);
  return bytes.every((byte, index) => byte === expected[index]);
}

export async function currentPushSubscription(): Promise<PushSubscription | null> {
  if (!isWebPushSupported()) return null;
  const registration = await navigator.serviceWorker.getRegistration("/");
  return (await registration?.pushManager.getSubscription()) ?? null;
}

type PushResult = { readonly ok: true } | { readonly ok: false; readonly error: string };

/** Subscribes this browser and registers it with the environment. Permission must be granted. */
async function subscribe(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
): Promise<PushResult> {
  const m = await getMessages();
  const key = await runAtomCommand(
    registry,
    serverEnvironment.webPushGetPublicKey,
    { environmentId, input: {} },
    { reportFailure: false },
  );
  if (key._tag === "Failure") {
    return { ok: false, error: m(msg("Could not reach the environment to set up alerts.")) };
  }
  await navigator.serviceWorker.register(SERVICE_WORKER_URL, { scope: "/" });
  const registration = await navigator.serviceWorker.ready;
  const serverKey = base64UrlBytes(key.value.publicKey);
  let subscription = await registration.pushManager.getSubscription();
  // A reset environment has new keys; the old subscription can never deliver again.
  if (subscription !== null && !sameKey(subscription.options.applicationServerKey, serverKey)) {
    await subscription.unsubscribe();
    subscription = null;
  }
  subscription ??= await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: serverKey,
  });
  const { endpoint, keys } = subscription.toJSON();
  if (endpoint === undefined || keys?.p256dh === undefined || keys.auth === undefined) {
    return { ok: false, error: m(msg("This browser did not return a push subscription.")) };
  }
  const registered = await runAtomCommand(
    registry,
    serverEnvironment.webPushRegister,
    {
      environmentId,
      input: { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth }, labels: pushLabels(m) },
    },
    { reportFailure: false },
  );
  if (registered._tag === "Failure") {
    return { ok: false, error: m(msg("The environment did not accept this browser for alerts.")) };
  }
  pushEnvironmentId = environmentId;
  return { ok: true };
}

export async function enableWebPush(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
): Promise<PushResult> {
  // The permission prompt needs the click that started this, so it comes before any await.
  const permission = await Notification.requestPermission();
  if (permission !== "granted") {
    const m = await getMessages();
    return {
      ok: false,
      error: m(msg("Allow notifications for this site in your browser settings, then try again.")),
    };
  }
  try {
    return await subscribe(registry, environmentId);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function disableWebPush(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
): Promise<void> {
  pushEnvironmentId = null;
  const subscription = await currentPushSubscription();
  if (subscription === null) return;
  await runAtomCommand(
    registry,
    serverEnvironment.webPushUnregister,
    { environmentId, input: { endpoint: subscription.endpoint } },
    { reportFailure: false },
  );
  await subscription.unsubscribe();
}

/**
 * Registers an existing subscription again at startup, so the environment knows this browser's
 * current session and language, and opens threads that a tapped alert names.
 */
export function startWebPush(registry: AtomRegistry.AtomRegistry, router: AnyRouter): void {
  if (!isWebPushSupported()) return;
  navigator.serviceWorker.addEventListener("message", (event: MessageEvent) => {
    const data: unknown = event.data;
    if (
      typeof data === "object" &&
      data !== null &&
      "type" in data &&
      data.type === "t3code:open-path" &&
      "path" in data &&
      typeof data.path === "string" &&
      data.path.startsWith("/")
    ) {
      void router.navigate({ href: data.path });
    }
  });
  let synced = false;
  const sync = (environmentId: EnvironmentId | null) => {
    if (synced || environmentId === null) return;
    synced = true;
    void (async () => {
      if (Notification.permission !== "granted" || (await currentPushSubscription()) === null) {
        return;
      }
      await subscribe(registry, environmentId).catch(() => undefined);
    })();
  };
  registry.subscribe(primaryEnvironmentIdAtom, sync, { immediate: true });
}
