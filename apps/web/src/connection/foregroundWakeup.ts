import type { Wakeups } from "@t3tools/client-runtime/connection";

const LONG_HIDDEN_AFTER_MS = 10_000;

/**
 * A phone suspends a hidden page and can drop its socket without a close event. A touch-first
 * browser therefore checks the socket as the mobile app does, instead of with the long desktop wait.
 */
export function foregroundWakeup(input: {
  readonly touchPrimary: boolean;
  readonly hiddenAtMs: number | null;
  readonly visibleAtMs: number;
}): Extract<
  Wakeups.ConnectionWakeup,
  "application-active" | "application-active-probe" | "application-active-long"
> {
  if (!input.touchPrimary) return "application-active";
  return input.hiddenAtMs !== null && input.visibleAtMs - input.hiddenAtMs >= LONG_HIDDEN_AFTER_MS
    ? "application-active-long"
    : "application-active-probe";
}
