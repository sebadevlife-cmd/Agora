import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { AppError } from "../../lib/errors.ts";

const DEV_KEY_SEED = "agora-dev-vault-key-no-usar-en-produccion";

/**
 * Clave maestra de 32 bytes: VAULT_MASTER_KEY en hex (64), base64 (44) o cualquier
 * frase de 32+ caracteres (se deriva con SHA-256). Sin clave sólo se permite fuera de producción.
 */
export function masterKey(raw: string | undefined, production: boolean): Buffer {
  if (!raw) {
    if (production) throw new AppError(503, "vault_unconfigured", "La bóveda de secretos no está configurada.");
    return createHash("sha256").update(DEV_KEY_SEED).digest();
  }
  if (/^[\da-f]{64}$/i.test(raw)) return Buffer.from(raw, "hex");
  const b64 = Buffer.from(raw, "base64");
  if (b64.length === 32 && /^[A-Za-z0-9+/_-]+={0,2}$/.test(raw)) return b64;
  if (raw.length < 32) throw new AppError(503, "vault_unconfigured", "VAULT_MASTER_KEY es demasiado corta.");
  return createHash("sha256").update(raw).digest();
}

const aad = (orgId: string, name: string) => Buffer.from(`${orgId}:${name}`);

export function seal(key: Buffer, orgId: string, name: string, value: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad(orgId, name));
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), ciphertext.toString("base64url")].join(":");
}

export function open(key: Buffer, orgId: string, name: string, sealed: string): string {
  const [version, iv, tag, ciphertext] = sealed.split(":");
  if (version !== "v1" || !iv || !tag || ciphertext === undefined) {
    throw new AppError(500, "vault_corrupt", "No pudimos leer el secreto.");
  }
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
    decipher.setAAD(aad(orgId, name));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64url")), decipher.final()]).toString("utf8");
  } catch {
    throw new AppError(500, "vault_corrupt", "No pudimos leer el secreto.");
  }
}
