import { HELD_COMPOSER_SEND_BANNER_ID } from "./ComposerHeldSendBanner";
import { OPEN_QUESTIONS_BANNER_ID } from "./ComposerOpenQuestionsBanner";

interface ShelfItem {
  readonly id: string;
  readonly group?: string | undefined;
  readonly variant: string;
}

/**
 * The banners above the composer. While a question card or another blocking drawer is open, only
 * the held send, environment errors and warnings, and the open-questions line (D-16) stay.
 */
export function composerShelfItems<Item extends ShelfItem>(
  items: ReadonlyArray<Item>,
  hasBlockingTopDrawer: boolean,
): ReadonlyArray<Item> {
  return hasBlockingTopDrawer
    ? items.filter(
        (item) =>
          item.id === HELD_COMPOSER_SEND_BANNER_ID ||
          item.id === OPEN_QUESTIONS_BANNER_ID ||
          (item.group === "environment" &&
            (item.variant === "error" || item.variant === "warning")),
      )
    : items;
}
