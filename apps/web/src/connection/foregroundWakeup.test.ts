import { describe, expect, it } from "vite-plus/test";

import { foregroundWakeup } from "./foregroundWakeup";

describe("foregroundWakeup", () => {
  it.each([
    ["a desktop browser keeps the long check", false, 0, 60_000, "application-active"],
    ["a touch browser hidden briefly probes quickly", true, 0, 9_999, "application-active-probe"],
    ["a touch browser hidden 10 s or more resumes", true, 0, 10_000, "application-active-long"],
    ["a touch browser with no hidden time probes", true, null, 10_000, "application-active-probe"],
  ] as const)("%s", (_case, touchPrimary, hiddenAtMs, visibleAtMs, expected) => {
    expect(foregroundWakeup({ touchPrimary, hiddenAtMs, visibleAtMs })).toBe(expected);
  });
});
