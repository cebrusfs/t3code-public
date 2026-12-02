import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ComposerBannerStack } from "./ComposerBannerStack";
import { openQuestionsBannerItem } from "./ComposerOpenQuestionsBanner";

it("shows the open t3_question count as one line that opens the Questions page", async () => {
  const onOpenQuestions = vi.fn();
  await using screen = await render(
    <ComposerBannerStack items={[openQuestionsBannerItem({ count: 2, onOpenQuestions })]} />,
  );

  await expect.element(screen.getByText("This thread has 2 open questions")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Open questions" }));
  expect(onOpenQuestions).toHaveBeenCalledTimes(1);

  await screen.rerender(
    <ComposerBannerStack items={[openQuestionsBannerItem({ count: 1, onOpenQuestions })]} />,
  );
  await expect.element(screen.getByText("This thread has 1 open question")).toBeVisible();
});
