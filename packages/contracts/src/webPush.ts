import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

const Base64UrlKey = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
const PushLabel = TrimmedNonEmptyString.check(Schema.isMaxLength(120));

export const WebPushEndpoint = TrimmedNonEmptyString.check(
  Schema.isMaxLength(2048),
  Schema.isPattern(/^https:\/\//),
);

/** Notification titles in the device's language, which the server cannot translate itself. */
export const WebPushLabels = Schema.Struct({
  completed: PushLabel,
  failed: PushLabel,
  approval: PushLabel,
  input: PushLabel,
});
export type WebPushLabels = typeof WebPushLabels.Type;

/** A browser push subscription, as `PushSubscription.toJSON()` returns it, with its labels. */
export const WebPushRegisterInput = Schema.Struct({
  endpoint: WebPushEndpoint,
  keys: Schema.Struct({ p256dh: Base64UrlKey, auth: Base64UrlKey }),
  labels: WebPushLabels,
});
export type WebPushRegisterInput = typeof WebPushRegisterInput.Type;

export const WebPushUnregisterInput = Schema.Struct({ endpoint: WebPushEndpoint });
export type WebPushUnregisterInput = typeof WebPushUnregisterInput.Type;

export const WebPushPublicKeyResult = Schema.Struct({
  /** The VAPID application server key, base64url of the uncompressed P-256 point. */
  publicKey: Schema.String,
});
export type WebPushPublicKeyResult = typeof WebPushPublicKeyResult.Type;

export class WebPushError extends Schema.TaggedError<WebPushError>()("WebPushError", {
  detail: Schema.String,
}) {
  override get message() {
    return `Web push failed: ${this.detail}`;
  }
}

/** What the service worker receives in one push message. */
export const WebPushMessage = Schema.Struct({
  title: Schema.String,
  body: Schema.String,
  tag: Schema.String,
  /** The app path that opens the thread. */
  path: Schema.String,
});
export type WebPushMessage = typeof WebPushMessage.Type;
