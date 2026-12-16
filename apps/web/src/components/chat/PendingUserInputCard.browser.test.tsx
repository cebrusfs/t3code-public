import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import type { AssetUrlState } from "~/assets/assetUrls";
import "~/index.css";
import { render } from "../../../test/render";
import type { PendingUserInput } from "../../session-logic";
import { PendingUserInputCard } from "./PendingUserInputCard";

// The asset state of each image file. Each state keeps its identity across renders, as the real hook does.
const assets = vi.hoisted(() => new Map<string, AssetUrlState>());
vi.mock(import("~/assets/assetUrls"), async (original) => {
  const loading: AssetUrlState = { _tag: "Loading" };
  return {
    ...(await original()),
    useAssetUrlState: (_environmentId, resource) => {
      const path = resource !== null && "path" in resource ? resource.path : undefined;
      return (path === undefined ? undefined : assets.get(path)) ?? loading;
    },
  };
});

vi.mock(import("~/assets/longLivedAssetUrls"), async (original) => ({
  ...(await original()),
  useLongLivedAssetUrl: (_environmentId, resource) =>
    (resource._tag === "attachment" ? assets.get(resource.attachmentId) : undefined) ?? {
      _tag: "Loading",
    },
}));

const threadRef = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
const WIDE = "/home/me/shots/wide.png";
const TALL = "/home/me/shots/tall.png";

function addImage(path: string, width: number, height: number) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d")!;
  context.fillStyle = "#3a7";
  context.fillRect(0, 0, width, height);
  assets.set(path, {
    _tag: "Success",
    url: canvas.toDataURL("image/png"),
    expiresAt: Date.parse("2100-01-01T00:00:00.000Z"),
    imageDimensions: { width, height },
  });
}

const question = {
  id: "question-1",
  header: "Layout",
  question: "Which layout should the settings page use?",
  options: [
    { label: "Tabs", description: "One tab per group" },
    { label: "Sections", description: "One long page" },
  ],
  multiSelect: false,
};

function prompt(fields: {
  htmlRender?: PendingUserInput["questions"][number]["htmlRender"];
  explanation?: string;
  images?: ReadonlyArray<string>;
}) {
  return {
    requestId: RuntimeRequestId.make("question-media"),
    createdAt: "2026-12-03T00:00:00.000Z",
    dismissible: true,
    responseCapability: "message",
    responseMode: "message",
    questions: [{ ...question, ...fields }],
  } satisfies PendingUserInput;
}

function card(input: PendingUserInput, onToggleOption = vi.fn()) {
  return (
    <PendingUserInputCard
      prompt={input}
      cwd={undefined}
      threadRef={threadRef}
      disabled={false}
      isResponding={false}
      answers={{}}
      questionIndex={0}
      onToggleOption={onToggleOption}
      onAdvance={vi.fn()}
      digitShortcuts={false}
    />
  );
}

function widthContainer(width: number) {
  const container = document.createElement("div");
  container.style.width = `${width}px`;
  return container;
}

const box = (name: string) => page.getByRole("button", { name }).element().getBoundingClientRect();

it("lets the user try a sandboxed mockup and answer at phone width after an amend", async () => {
  const select = vi.fn();
  const preview = (attachmentId: string) => {
    const url = URL.createObjectURL(
      new Blob([`<button onclick="this.textContent='Tried'">${attachmentId}</button>`], {
        type: "text/html",
      }),
    );
    assets.set(attachmentId, {
      _tag: "Success",
      url,
      expiresAt: Date.parse("2100-01-01T00:00:00.000Z"),
    });
    return card(
      prompt({ htmlRender: { title: "Layout preview", attachmentId, height: 2000 } }),
      select,
    );
  };
  const container = widthContainer(340);
  await using screen = await render(preview("Before"), { container });
  try {
    const frame = screen.getByTitle("Layout preview");
    await expect.element(frame).toHaveAttribute("sandbox", "allow-scripts allow-forms");
    await page.frameLocator(frame).getByText("Before").click();
    await page.frameLocator(frame).getByText("Tried").click();
    const amended = preview("After");
    await screen.rerender(amended);
    await page.frameLocator(frame).getByText("After").click();
    await screen.rerender(<></>);
    await screen.rerender(amended);
    await page.frameLocator(frame).getByText("After").click();
    expect(container.scrollWidth).toBeLessThanOrEqual(container.clientWidth);
    await screen.getByText("Tabs").click();
    expect(select).toHaveBeenCalledWith("question-1", "Tabs");
  } finally {
    for (const key of ["Before", "After"]) {
      const asset = assets.get(key);
      if (asset?._tag === "Success") URL.revokeObjectURL(asset.url);
      assets.delete(key);
    }
  }
});

it("shows the images as small thumbnails in a row that wraps at phone width", async () => {
  addImage(WIDE, 1280, 800);
  addImage(TALL, 400, 1200);
  const container = widthContainer(900);
  await using screen = await render(card(prompt({ images: [WIDE, TALL] })), { container });

  await expect.element(screen.getByRole("button", { name: "Preview wide.png" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Preview tall.png" })).toBeVisible();
  await expect.poll(() => box("Preview wide.png").height, { timeout: 2_000 }).toBeGreaterThan(150);
  const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
  const wide = box("Preview wide.png");
  const tall = box("Preview tall.png");
  // At most 10rem high, with the width that keeps the picture's shape, side by side on a desktop.
  expect(wide.height).toBeLessThanOrEqual(10 * rem + 2);
  expect(tall.height).toBeLessThanOrEqual(10 * rem + 2);
  expect(wide.width / wide.height).toBeCloseTo(1280 / 800, 1);
  expect(tall.width / tall.height).toBeCloseTo(400 / 1200, 1);
  expect(Math.abs(tall.top - wide.top)).toBeLessThan(1);
  expect(tall.left).toBeGreaterThan(wide.right);
  // Under the question text, above the options.
  const questionText = screen.getByText("Which layout should the settings page use?").element();
  expect(questionText.getBoundingClientRect().bottom).toBeLessThanOrEqual(wide.top);
  expect(screen.getByText("Tabs").element().getBoundingClientRect().top).toBeGreaterThan(
    wide.bottom,
  );

  // A phone-width card has no room for both on one line.
  container.style.width = "320px";
  await expect
    .poll(() => box("Preview tall.png").top)
    .toBeGreaterThanOrEqual(box("Preview wide.png").bottom);
  expect(box("Preview wide.png").width).toBeLessThanOrEqual(320);

  await userEvent.click(screen.getByRole("button", { name: "Preview wide.png" }));

  await expect.element(page.getByRole("dialog")).toBeVisible();
});

it("shows the explanation in a fold that is closed until clicked", async () => {
  await using screen = await render(
    card(prompt({ explanation: "Tabs hide the **advanced** group behind a click." })),
  );
  await expect
    .element(screen.getByText("Which layout should the settings page use?"))
    .toBeVisible();

  const fold = screen.getByRole("button", { name: "Details" });
  await expect.element(fold).toHaveAttribute("aria-expanded", "false");
  expect(screen.container.textContent).not.toContain("behind a click");

  await userEvent.click(fold);

  await expect.element(screen.getByText("advanced")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Details" }))
    .toHaveAttribute("aria-expanded", "true");
});

it("renders no image row and no fold for a question without them", async () => {
  await using screen = await render(card(prompt({})));
  await expect
    .element(screen.getByText("Which layout should the settings page use?"))
    .toBeVisible();

  expect(screen.container.querySelector("[data-pending-user-input-images]")).toBeNull();
  expect(screen.container.querySelector("[data-markdown-details]")).toBeNull();
  expect(screen.container.querySelector("img")).toBeNull();
});
