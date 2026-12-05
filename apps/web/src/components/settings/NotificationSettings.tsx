import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { RegistryContext } from "@effect/atom-react";
import { useGT, useMessages } from "gt-react";
import { useContext, useEffect, useState } from "react";

import {
  hasDesktopNotifications,
  hasNotificationSound,
  NOTIFICATION_MODE_LABELS,
  unlockNotificationAudio,
} from "../../threadNotifications";
import { usePrimaryEnvironmentId } from "../../state/environments";
import {
  currentPushSubscription,
  disableWebPush,
  enableWebPush,
  isWebPushSupported,
} from "../../webPush";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

export function NotificationSettings() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const mode = useScopedSettings((settings) => settings.notificationMode);
  const updateSettings = useUpdateScopedSettings();
  const [permissionMessage, setPermissionMessage] = useState<string | null>(null);
  const [requesting, setRequesting] = useState(false);

  return (
    <SettingsRow
      {...searchableSetting("thread-notifications")}
      description={
        permissionMessage ??
        gt`System alerts when a thread finishes, fails, or needs input or approval. Applies to this device while T3 Code is open.`
      }
      control={
        <Select
          value={mode}
          disabled={requesting}
          onValueChange={async (value) => {
            if (
              value !== "off" &&
              value !== "notifications" &&
              value !== "sound" &&
              value !== "notifications-and-sound"
            )
              return;
            setPermissionMessage(null);
            if (hasNotificationSound(value)) unlockNotificationAudio();
            if (hasDesktopNotifications(value)) {
              if (typeof Notification === "undefined" || !window.isSecureContext) {
                setPermissionMessage(
                  gt`Notifications need a supported browser over HTTPS, or the desktop app. Sound only is still available.`,
                );
                return;
              }
              setRequesting(true);
              const permission = await settlePromise(() => Notification.requestPermission());
              setRequesting(false);
              if (permission._tag === "Failure") {
                setPermissionMessage(
                  gt`Notifications are unavailable in this browser. Sound only is still available.`,
                );
                return;
              }
              if (permission.value !== "granted") {
                setPermissionMessage(
                  gt`Allow notifications in your browser or system settings, then choose this option again. Sound only is still available.`,
                );
                return;
              }
            }
            updateSettings({ notificationMode: value });
          }}
        >
          <SelectTrigger size="sm" className="w-full sm:w-56" aria-label={gt`Thread notifications`}>
            <SelectValue>{m(NOTIFICATION_MODE_LABELS[mode])}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {Object.entries(NOTIFICATION_MODE_LABELS).map(([value, label]) => (
              <SelectItem key={value} hideIndicator value={value}>
                {m(label)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

/** Web Push from the environment that serves this page, for a phone app in the background. */
export function BackgroundNotificationSettings() {
  const searchableSetting = useSearchableSetting();
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const environmentId = usePrimaryEnvironmentId();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The subscription lives in the browser's push service, outside React.
  useEffect(() => {
    let active = true;
    void currentPushSubscription().then(
      (subscription) => active && setEnabled(subscription !== null),
      () => active && setEnabled(false),
    );
    return () => {
      active = false;
    };
  }, []);

  if (!isWebPushSupported() || environmentId === null) return null;

  return (
    <SettingsRow
      {...searchableSetting("background-notifications")}
      description={
        error ??
        gt`System alerts on this device even while T3 Code is closed or in the background. Alerts come from this environment only.`
      }
      control={
        <Switch
          checked={enabled === true}
          disabled={enabled === null || busy}
          aria-label={gt`Background notifications`}
          onCheckedChange={async (checked) => {
            setError(null);
            setBusy(true);
            if (checked) {
              const result = await enableWebPush(registry, environmentId);
              if (result.ok) setEnabled(true);
              else setError(result.error);
            } else {
              await disableWebPush(registry, environmentId).catch(() => undefined);
              setEnabled((await currentPushSubscription().catch(() => null)) !== null);
            }
            setBusy(false);
          }}
        />
      }
    />
  );
}
