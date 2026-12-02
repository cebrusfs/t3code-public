import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { ComposerBannerStack } from "./ComposerBannerStack";
import { terminalEnvironment } from "../../state/terminal";
import { runningShellCommandsBannerItem } from "./ComposerHeldSendBanner";
import { trackRunningShellCommand, type RunningShellCommand } from "./preparingComposerImages";

type StopResult = { readonly _tag: "Success" } | { readonly _tag: "Failure" };
const stopRequests = vi.hoisted(
  () =>
    [] as Array<{
      readonly command: unknown;
      readonly value: unknown;
      readonly finish: (result: StopResult) => void;
    }>,
);

vi.mock("../../state/use-atom-command", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/use-atom-command")>()),
  useAtomCommand: (command: unknown) => (value: unknown) =>
    new Promise<StopResult>((finish) => {
      stopRequests.push({ command, value, finish });
    }),
}));

const environmentId = EnvironmentId.make("environment-stop");

// Finishing a tracked command also clears its Stopping state, so no test sees another's.
function track(...commands: ReadonlyArray<RunningShellCommand>): Disposable {
  stopRequests.length = 0;
  const finishers = commands.map((running) => trackRunningShellCommand("target-stop", running));
  return {
    [Symbol.dispose]: () => {
      for (const finish of finishers) finish();
      stopRequests.length = 0;
    },
  };
}

it("stops a running command once and stays pending until the request ends", async () => {
  const running = { runId: "run-1", environmentId, command: "npm run dev" };
  using _tracked = track(running);
  await using _screen = await render(
    <ComposerBannerStack items={[runningShellCommandsBannerItem([running])]} />,
  );
  const stop = page.getByRole("button", { name: "Stop ! npm run dev" });

  await stop.click();
  await expect.element(stop).toBeDisabled();
  await expect.element(stop).toHaveTextContent("Stopping");
  stop.element().dispatchEvent(new MouseEvent("click", { bubbles: true }));

  expect(stopRequests.map((request) => request.value)).toEqual([
    { environmentId, input: { runId: "run-1" } },
  ]);
  expect(stopRequests[0]!.command).toBe(terminalEnvironment.stopCommand);

  // A failed request lets the user try again.
  stopRequests[0]!.finish({ _tag: "Failure" });
  await expect.element(stop).toBeEnabled();
  await expect.element(stop).toHaveTextContent("Stop");
});

it("gives each of several running commands its own Stop button", async () => {
  const first = { runId: "run-a", environmentId, command: "tail -f a.log" };
  const second = { runId: "run-b", environmentId, command: "tail -f b.log" };
  using _tracked = track(first, second);
  await using _screen = await render(
    <ComposerBannerStack items={[runningShellCommandsBannerItem([first, second])]} />,
  );

  await page.getByRole("button", { name: "Stop ! tail -f b.log" }).click();

  expect(stopRequests.map((request) => request.value)).toEqual([
    { environmentId, input: { runId: "run-b" } },
  ]);
  expect(stopRequests[0]!.command).toBe(terminalEnvironment.stopCommand);
  await expect.element(page.getByRole("button", { name: "Stop ! tail -f a.log" })).toBeEnabled();
});
