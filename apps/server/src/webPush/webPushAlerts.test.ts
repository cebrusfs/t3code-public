import { describe, expect, it } from "@effect/vitest";

import {
  isPushServiceEndpoint,
  nextThreadAlert,
  type ThreadAlertMemory,
  type ThreadObservation,
} from "./webPushAlerts.ts";

function run(observations: ReadonlyArray<ThreadObservation>) {
  let memory: ThreadAlertMemory | undefined;
  return observations.map((observation) => {
    const step = nextThreadAlert(memory, observation);
    memory = step.memory;
    return step.alert;
  });
}

const running = { phase: "running", requestId: null, runKey: "run-1:" } as const;

describe("nextThreadAlert", () => {
  it("treats the first observation as a baseline", () => {
    expect(run([{ phase: "completed", requestId: null, runKey: "run-1:t1" }])).toEqual([null]);
    expect(run([{ phase: "waiting_for_approval", requestId: "r1", runKey: "run-1:" }])).toEqual([
      null,
    ]);
  });

  it("announces each new request once", () => {
    expect(
      run([
        running,
        { phase: "waiting_for_approval", requestId: "r1", runKey: "run-1:" },
        { phase: "waiting_for_approval", requestId: "r1", runKey: "run-1:" },
        { phase: "waiting_for_approval", requestId: "r2", runKey: "run-1:" },
        running,
        { phase: "waiting_for_input", requestId: "r3", runKey: "run-1:" },
      ]),
    ).toEqual([null, "approval", null, "approval", null, "input"]);
  });

  it("announces each finished run once", () => {
    expect(
      run([
        running,
        { phase: "completed", requestId: null, runKey: "run-1:t1" },
        { phase: "completed", requestId: null, runKey: "run-1:t1" },
        { phase: null, requestId: null, runKey: "run-1:t1" },
        { phase: "running", requestId: null, runKey: "run-2:" },
        { phase: "failed", requestId: null, runKey: "run-2:t2" },
      ]),
    ).toEqual([null, "completed", null, null, null, "failed"]);
  });
});

describe("isPushServiceEndpoint", () => {
  it.each([
    ["https://fcm.googleapis.com/fcm/send/abc", true],
    ["https://jmt17.google.com/fcm/send/abc", true],
    ["https://web.push.apple.com/abc", true],
    ["https://updates.push.services.mozilla.com/wpush/v2/abc", true],
    ["https://wns2-par02p.notify.windows.com/w/?token=abc", true],
    ["http://fcm.googleapis.com/fcm/send/abc", false],
    ["https://fcm.googleapis.com:8443/fcm/send/abc", false],
    ["https://evilfcm.googleapis.com.example.com/abc", false],
    ["https://notgoogle.com/abc", false],
    ["https://localhost/abc", false],
    ["not a url", false],
  ])("%s", (endpoint, expected) => {
    expect(isPushServiceEndpoint(endpoint)).toBe(expected);
  });
});
