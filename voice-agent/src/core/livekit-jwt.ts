import { createHash, createHmac } from "node:crypto";

const b64url = (value: Buffer | string) => Buffer.from(value).toString("base64url");

/** JWT HS256 como los de LiveKit (para firmar webhooks en el arnés). */
export function signJwt(apiKey: string, apiSecret: string, claims: Record<string, unknown>, ttlSeconds = 300): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iss: apiKey, nbf: now - 5, exp: now + ttlSeconds, ...claims }));
  const signature = createHmac("sha256", apiSecret).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${signature}`;
}

export function signWebhookBody(body: string, apiKey: string, apiSecret: string): string {
  return signJwt(apiKey, apiSecret, { sha256: createHash("sha256").update(body).digest("base64") });
}
