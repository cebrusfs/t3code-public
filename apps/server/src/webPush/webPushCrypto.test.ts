// oxlint-disable effecttsgo/node-builtin-import -- Verifies the VAPID signature with the raw public key.
import * as NodeCrypto from "node:crypto";
import { describe, expect, it } from "@effect/vitest";

import { encryptPushPayload, generateVapidKeys, vapidAuthorization } from "./webPushCrypto.ts";

// RFC 8291, Section 5 and Appendix A.
const RFC_RECEIVER_PUBLIC =
  "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";
const RFC_AUTH = "BTBZMqHH6r4Tts7J_aSIgg";
const RFC_SENDER_PRIVATE = "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw";
const RFC_SALT = "DGv6ra1nlYgDCS1FRnbzlw";
const RFC_HEADER =
  "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8";
const RFC_CIPHERTEXT =
  "8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ";

describe("encryptPushPayload", () => {
  it("reproduces the RFC 8291 example", () => {
    const body = encryptPushPayload({
      subscription: { p256dh: RFC_RECEIVER_PUBLIC, auth: RFC_AUTH },
      plaintext: Buffer.from("When I grow up, I want to be a watermelon"),
      senderPrivateKey: RFC_SENDER_PRIVATE,
      salt: RFC_SALT,
    });
    expect(body).toEqual(
      Buffer.concat([
        Buffer.from(RFC_HEADER, "base64url"),
        Buffer.from(RFC_CIPHERTEXT, "base64url"),
      ]),
    );
  });

  it("uses a new salt and sender key for each message", () => {
    const input = {
      subscription: { p256dh: RFC_RECEIVER_PUBLIC, auth: RFC_AUTH },
      plaintext: Buffer.from("same"),
    };
    expect(encryptPushPayload(input).equals(encryptPushPayload(input))).toBe(false);
  });
});

describe("vapidAuthorization", () => {
  it("signs a JWT for the push service origin that the public key verifies", () => {
    const keys = generateVapidKeys();
    const header = vapidAuthorization({
      keys,
      endpoint: "https://fcm.googleapis.com/fcm/send/abc",
      subject: "https://example.com",
      nowMs: 1_000_000,
    });
    const match = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header);
    expect(match).not.toBeNull();
    const [, encodedHeader, encodedClaims, signature, publicKey] = match!;
    expect(publicKey).toBe(keys.publicKey);
    expect(JSON.parse(Buffer.from(encodedClaims!, "base64url").toString())).toEqual({
      aud: "https://fcm.googleapis.com",
      exp: 1_000 + 12 * 60 * 60,
      sub: "https://example.com",
    });
    const point = Buffer.from(keys.publicKey, "base64url");
    const verifier = NodeCrypto.createPublicKey({
      key: {
        kty: "EC",
        crv: "P-256",
        x: point.subarray(1, 33).toString("base64url"),
        y: point.subarray(33, 65).toString("base64url"),
      },
      format: "jwk",
    });
    expect(
      NodeCrypto.verify(
        "sha256",
        Buffer.from(`${encodedHeader}.${encodedClaims}`),
        { key: verifier, dsaEncoding: "ieee-p1363" },
        Buffer.from(signature!, "base64url"),
      ),
    ).toBe(true);
  });
});
