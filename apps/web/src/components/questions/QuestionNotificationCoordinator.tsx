import { threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId, QuestionListItem } from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import { AsyncResult, type AtomRegistry } from "effect/reactivity";
import { msg } from "gt-react";
import { MessageCircleQuestionIcon } from "lucide-react";

import { getClientSettings } from "../../hooks/useSettings";
import { m } from "../../i18n/messages";
import { environmentSummaries } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import { hasNotificationSound, playNotificationSound } from "../../threadNotifications";
import { toastManager } from "../ui/toast";
import { createQuestionAnnouncer, questionNotificationPresentation } from "./questions.logic";

const QUESTIONS_PATH = "/questions";

/**
 * Announces each new open question once, with the thread title and the first header. It follows
 * the notification settings: a sound, an in-app toast while the window has focus, else a desktop
 * notification. The first list of an environment and an amend announce nothing. App-lifetime.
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

  const present = (environmentId: EnvironmentId, items: ReadonlyArray<QuestionListItem>) => {
    const hidden = registry.get(environmentThreadShells.hiddenThreadKeysAtom);
    const shown = items.filter(
      (item) => !hidden.has(threadKey({ environmentId, threadId: item.threadId })),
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
    if (show === null) return;
    for (const item of shown) {
      const title = m(msg("New question"));
      const header = item.questions[0]?.header;
      // Both parts are the agent's and the user's own text.
      const body = header === undefined ? item.threadTitle : `${item.threadTitle}: ${header}`;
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
        continue;
      }
      try {
        const notification = new Notification(title, {
          body,
          tag: `question:${item.requestId}`,
          silent: true,
        });
        notification.addEventListener("click", () => {
          notification.close();
          window.focus();
          void window.desktopBridge?.revealWindow().catch(() => undefined);
          openQuestions();
        });
      } catch {
        // Some browsers expose Notification but reject desktop presentation.
      }
    }
  };

  const watch = (environmentId: EnvironmentId) =>
    registry.subscribe(
      serverEnvironment.questionsLive({ environmentId, input: {} }),
      (result) => {
        const list = AsyncResult.getOrElse(result, () => null);
        if (list === null) return;
        const announced = announcer.observe(environmentId, list.questions);
        if (announced.length > 0) present(environmentId, announced);
      },
      { immediate: true },
    );

  // The ids an environment has seen stay across a reconnect, so a reconnect announces only
  // questions that are really new.
  const sync = (environmentIds: ReadonlyArray<EnvironmentId>) => {
    const active = new Set(environmentIds);
    for (const [environmentId, unsubscribe] of watched) {
      if (active.has(environmentId)) continue;
      unsubscribe();
      watched.delete(environmentId);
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
  };
}
