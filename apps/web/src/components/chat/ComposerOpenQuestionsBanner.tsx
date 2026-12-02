import { mSource, msg, part, plural } from "gt-react";
import { MessageCircleQuestionIcon } from "lucide-react";

import type { MessageResolver } from "../../i18n/messages";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

export const OPEN_QUESTIONS_BANNER_ID = "open-questions";

/**
 * D-16: the open `t3_question` questions of this thread, as one line instead of cards. They are
 * answered on the Questions page, so they do not take the composer from the user.
 */
export function openQuestionsBannerItem(
  input: { readonly count: number; readonly onOpenQuestions: () => void },
  resolve: MessageResolver = mSource,
): ComposerBannerStackItem {
  return {
    id: OPEN_QUESTIONS_BANNER_ID,
    variant: "info",
    icon: <MessageCircleQuestionIcon />,
    title: resolve(
      msg`${plural(
        { count: input.count },
        {
          one: part`This thread has ${{ count: input.count }} open question`,
          other: part`This thread has ${{ count: input.count }} open questions`,
        },
      )}`,
    ),
    actions: (
      <Button size="xs" variant="ghost" onClick={input.onOpenQuestions}>
        {resolve(msg({ context: "action: open the Questions page" })`Open questions`)}
      </Button>
    ),
  };
}
