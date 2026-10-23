import { createHash, randomBytes, webcrypto } from "node:crypto";

/** URL-safe random token of `byteLength` random bytes. */
export function randomToken(byteLength = 32): string {
  return randomBytes(byteLength).toString("base64url");
}

/** SHA-256 of a token, hex: what the store is keyed by, so a leaked database holds no usable tokens. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** AES-256-GCM over JSON, keyed by the 32-byte hex GRANT_ENCRYPTION_KEY. Output: base64url(iv || ciphertext+tag). */
export class PropsCipher {
  private keyPromise: Promise<webcrypto.CryptoKey>;

  constructor(hexKey: string) {
    if (!/^[0-9a-f]{64}$/i.test(hexKey)) throw new Error("encryption key must be 32 bytes as hex");
    this.keyPromise = webcrypto.subtle.importKey("raw", Buffer.from(hexKey, "hex"), { name: "AES-GCM" }, false, [
      "encrypt",
      "decrypt",
    ]);
  }

  async encrypt(value: unknown): Promise<string> {
    const iv = randomBytes(12);
    const ct = await webcrypto.subtle.encrypt({ name: "AES-GCM", iv }, await this.keyPromise, Buffer.from(JSON.stringify(value)));
    return Buffer.concat([iv, Buffer.from(ct)]).toString("base64url");
  }

  async decrypt<T>(blob: string): Promise<T> {
    const bytes = Buffer.from(blob, "base64url");
    const pt = await webcrypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.subarray(0, 12) }, await this.keyPromise, bytes.subarray(12));
    return JSON.parse(Buffer.from(pt).toString()) as T;
  }
}
