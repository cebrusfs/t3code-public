import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId, QuestionListItem } from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import { AsyncResult, type AtomRegistry } from "effect/reactivity";
import { getMessages, msg, part, plural } from "gt-react";
import { MessageCircleQuestionIcon } from "lucide-react";

import { getClientSettings } from "../../hooks/useSettings";

import { environmentSummaries } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import { hasNotificationSound, playNotificationSound } from "../../threadNotifications";
import { toastManager } from "../ui/toast";
import {
  createQuestionAnnouncer,
  createQuestionBatcher,
  questionAnnouncement,
  questionNotificationPresentation,
} from "./questions.logic";

const QUESTIONS_PATH = "/questions";

/**
 * Announces new open questions once, with the thread title and the headers. Questions that
 * arrive within a short window share one notification. It follows the notification settings: a sound, an in-app
 * toast while the window has focus, else a desktop notification. The first list of an
 * environment and an amend announce nothing. App-lifetime.
 */
export function startQuestionNotifications(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
): () => void {
  const announcer = createQuestionAnnouncer();
  const watched = new Map<EnvironmentId, () => void>();

  const openQuestions = () => {
    void router.navigate({ to: QUESTIONS_PATH });
  };

  // The newest open request ids of each environment. A question answered, withdrawn or archived
  // inside the batch window is gone from it by the time the batch is presented.
  const openIds = new Map<EnvironmentId, ReadonlySet<string>>();

  const present = async (environmentId: EnvironmentId, items: ReadonlyArray<QuestionListItem>) => {
    const m = await getMessages();
    const hidden = registry.get(environmentThreadShells.hiddenThreadKeysAtom);
    const open = openIds.get(environmentId);
    const shown = items.filter(
      (item) =>
        open?.has(item.requestId) === true &&
        !hidden.has(threadKey({ environmentId, threadId: item.threadId })),
    );
    if (shown.length === 0) return;
    const { notificationMode: mode, inAppNotificationsEnabled } = getClientSettings();
    const { sound, show } = questionNotificationPresentation({
      mode,
      inAppNotificationsEnabled,
      looking: document.visibilityState === "visible" && document.hasFocus(),
      onQuestionsPage: router.state.location.pathname === QUESTIONS_PATH,
      desktopPermitted:
        typeof Notification !== "undefined" && Notification.permission === "granted",
    });
    if (sound) {
      void playNotificationSound("input", () =>
        hasNotificationSound(getClientSettings().notificationMode),
      );
    }
    const announcement = questionAnnouncement(shown);
    if (show === null || announcement === null) return;
    const { count, body, tag } = announcement;
    const title =
      count === 1
        ? m(msg("New question"))
        : m(
            msg`${plural(
              { count },
              {
                one: part`${{ count }} new question`,
                other: part`${{ count }} new questions`,
              },
            )}`,
          );
    if (show === "toast") {
      const toastId = toastManager.add({
        type: "info",
        title,
        description: body,
        data: {
          hideCopyButton: true,
          leadingIcon: (
            <MessageCircleQuestionIcon aria-hidden className="size-4 text-info-foreground" />
          ),
        },
        actionProps: {
          children: m(msg({ context: "action: open the Questions page" })`Open questions`),
          onClick: () => {
            toastManager.close(toastId);
            openQuestions();
          },
        },
      });
      return;
    }
    try {
      const notification = new Notification(title, { body, tag, silent: true });
      notification.addEventListener("click", () => {
        notification.close();
        window.focus();
        void window.desktopBridge?.revealWindow().catch(() => undefined);
        openQuestions();
      });
    } catch {
      // Some browsers expose Notification but reject desktop presentation.
    }
  };

  // The questions of one ask arrive in a few list updates and share one notification.
  const batcher = createQuestionBatcher((id, items) => {
    void present(id, items);
  });

  const watch = (environmentId: EnvironmentId) =>
    registry.subscribe(
      serverEnvironment.questionsLive({ environmentId, input: {} }),
      (result) => {
        const list = AsyncResult.getOrElse(result, () => null);
        if (list === null) return;
        openIds.set(environmentId, new Set(list.questions.map((item) => item.requestId)));
        batcher.add(environmentId, announcer.observe(environmentId, list.questions));
      },
      { immediate: true },
    );

  // The ids an environment has seen stay across a reconnect, so a reconnect announces only
  // questions that are really new.
  const sync = (environmentIds: ReadonlyArray<EnvironmentId>) => {
    const active = new Set(environmentIds);
    // A removed or disconnected environment announces nothing that was still waiting.
    batcher.retain(active);
    for (const [environmentId, unsubscribe] of watched) {
      if (active.has(environmentId)) continue;
      unsubscribe();
      watched.delete(environmentId);
      openIds.delete(environmentId);
    }
    for (const environmentId of environmentIds) {
      if (!watched.has(environmentId)) watched.set(environmentId, watch(environmentId));
    }
  };
  const forgetRemoved = (environmentIds: ReadonlyArray<EnvironmentId>) => {
    announcer.retain(new Set(environmentIds));
  };

  const unsubscribeConnected = registry.subscribe(
    environmentSummaries.connectedEnvironmentIdsAtom,
    sync,
    { immediate: true },
  );
  const unsubscribeKnown = registry.subscribe(
    environmentSummaries.environmentIdsAtom,
    forgetRemoved,
    { immediate: true },
  );

  return () => {
    unsubscribeConnected();
    unsubscribeKnown();
    for (const unsubscribe of watched.values()) unsubscribe();
    watched.clear();
    batcher.dispose();
  };
}
