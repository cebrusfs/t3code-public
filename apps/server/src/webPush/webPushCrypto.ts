// oxlint-disable effecttsgo/node-builtin-import -- Web Push needs raw P-256 points, ECDH and HKDF, which Effect crypto does not expose.
import * as NodeCrypto from "node:crypto";

/** A P-256 key pair, both halves as base64url: the raw uncompressed point and the scalar `d`. */
export interface VapidKeys {
  readonly publicKey: string;
  readonly privateKey: string;
}

export interface PushSubscriptionKeys {
  /** The browser's P-256 public key, base64url of the uncompressed point. */
  readonly p256dh: string;
  /** The browser's 16-byte authentication secret, base64url. */
  readonly auth: string;
}

const RECORD_SIZE = 4096;

const fromBase64Url = (value: string) => Buffer.from(value, "base64url");

export function generateVapidKeys(): VapidKeys {
  const ecdh = NodeCrypto.createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    publicKey: ecdh.getPublicKey().toString("base64url"),
    privateKey: ecdh.getPrivateKey().toString("base64url"),
  };
}

function privateKeyObject(keys: VapidKeys) {
  const point = fromBase64Url(keys.publicKey);
  return NodeCrypto.createPrivateKey({
    key: {
      kty: "EC",
      crv: "P-256",
      d: keys.privateKey,
      x: point.subarray(1, 33).toString("base64url"),
      y: point.subarray(33, 65).toString("base64url"),
    },
    format: "jwk",
  });
}

/** The RFC 8292 `Authorization` header for one push service origin. */
export function vapidAuthorization(input: {
  readonly keys: VapidKeys;
  readonly endpoint: string;
  readonly subject: string;
  readonly nowMs: number;
}): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${encode({ typ: "JWT", alg: "ES256" })}.${encode({
    aud: new URL(input.endpoint).origin,
    exp: Math.floor(input.nowMs / 1000) + 12 * 60 * 60,
    sub: input.subject,
  })}`;
  const signature = NodeCrypto.sign("sha256", Buffer.from(unsigned), {
    key: privateKeyObject(input.keys),
    dsaEncoding: "ieee-p1363",
  });
  return `vapid t=${unsigned}.${signature.toString("base64url")}, k=${input.keys.publicKey}`;
}

const hkdf = (salt: Buffer, ikm: Buffer, info: Buffer, length: number) =>
  Buffer.from(NodeCrypto.hkdfSync("sha256", ikm, salt, info, length));

/**
 * Encrypts one push message body with the RFC 8291 `aes128gcm` content coding.
 * Tests pass `senderPrivateKey` and `salt` to reproduce the RFC example.
 */
export function encryptPushPayload(input: {
  readonly subscription: PushSubscriptionKeys;
  readonly plaintext: Uint8Array;
  readonly senderPrivateKey?: string;
  readonly salt?: string;
}): Buffer {
  const receiverPublicKey = fromBase64Url(input.subscription.p256dh);
  const authSecret = fromBase64Url(input.subscription.auth);
  const sender = NodeCrypto.createECDH("prime256v1");
  if (input.senderPrivateKey === undefined) sender.generateKeys();
  else sender.setPrivateKey(fromBase64Url(input.senderPrivateKey));
  const senderPublicKey = sender.getPublicKey();
  const sharedSecret = sender.computeSecret(receiverPublicKey);

  const keyInfo = Buffer.concat([
    Buffer.from("WebPush: info\0"),
    receiverPublicKey,
    senderPublicKey,
  ]);
  const ikm = hkdf(authSecret, sharedSecret, keyInfo, 32);
  const salt = input.salt === undefined ? NodeCrypto.randomBytes(16) : fromBase64Url(input.salt);
  const contentKey = hkdf(salt, ikm, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = hkdf(salt, ikm, Buffer.from("Content-Encoding: nonce\0"), 12);

  const cipher = NodeCrypto.createCipheriv("aes-128-gcm", contentKey, nonce);
  // A single record ends with the 0x02 padding delimiter.
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.concat([input.plaintext, Buffer.from([2])])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);

  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(senderPublicKey.length, 20);
  return Buffer.concat([header, senderPublicKey, ciphertext]);
}

/** A short notification tag; Windows drops toasts whose tag is long. */
export function pushTag(key: string): string {
  return NodeCrypto.createHash("sha256").update(key).digest("base64url").slice(0, 16);
}
