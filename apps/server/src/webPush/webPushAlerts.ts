import type { AgentAwarenessPhase } from "@t3tools/shared/agentAwareness";

export type WebPushAlertKind = "approval" | "input" | "completed" | "failed";

/** What the last observation of one thread recorded, so a repeated state alerts once. */
export interface ThreadAlertMemory {
  readonly requestId: string | null;
  readonly terminalKey: string | null;
}

export interface ThreadObservation {
  readonly phase: AgentAwarenessPhase | null;
  readonly requestId: string | null;
  /** Names the run that ended, so each run alerts once. */
  readonly runKey: string;
}

export interface ThreadAlertStep {
  readonly memory: ThreadAlertMemory;
  /** A completion is only a candidate: the caller confirms it after a short wait. */
  readonly alert: WebPushAlertKind | null;
}

/**
 * The first observation of a thread is a baseline and never alerts, so a restart does not
 * repeat what the phone already showed.
 */
export function nextThreadAlert(
  previous: ThreadAlertMemory | undefined,
  observation: ThreadObservation,
): ThreadAlertStep {
  const { phase } = observation;
  const waiting = phase === "waiting_for_approval" || phase === "waiting_for_input";
  const terminal = phase === "completed" || phase === "failed";
  const memory: ThreadAlertMemory = {
    requestId: waiting ? observation.requestId : null,
    terminalKey: terminal ? `${phase}:${observation.runKey}` : (previous?.terminalKey ?? null),
  };
  if (previous === undefined) return { memory, alert: null };
  if (waiting && observation.requestId !== previous.requestId) {
    return { memory, alert: phase === "waiting_for_input" ? "input" : "approval" };
  }
  if (terminal && memory.terminalKey !== previous.terminalKey) {
    return { memory, alert: phase === "completed" ? "completed" : "failed" };
  }
  return { memory, alert: null };
}

// Chrome also hands out endpoints on other Google hosts, such as jmt17.google.com.
const PUSH_SERVICE_HOSTS = [
  "googleapis.com",
  "google.com",
  "push.services.mozilla.com",
  "notify.windows.com",
  "push.apple.com",
];

/** The server only posts to browser push services, so a client cannot aim it at another host. */
export function isPushServiceEndpoint(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.port === "" &&
    PUSH_SERVICE_HOSTS.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`))
  );
}
