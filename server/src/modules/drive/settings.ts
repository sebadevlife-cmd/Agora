import { randomBytes } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { serverRoot } from "../../lib/config.ts";

const envSchema = z.object({
  DRIVE_DIR: z.string().default(".data/files"),
  DRIVE_MAX_MB: z.coerce.number().positive().max(5120).default(50),
  DRIVE_URL_TTL_SECONDS: z.coerce.number().int().min(10).max(7 * 24 * 3600).default(300),
  DRIVE_URL_SECRET: z.string().min(32).optional(),
  S3_ENDPOINT: z.string().url().optional(),
  S3_REGION: z.string().default("us-east-1"),
  S3_BUCKET: z.string().optional(),
  S3_ACCESS_KEY: z.string().optional(),
  S3_SECRET_KEY: z.string().optional(),
  S3_FORCE_PATH_STYLE: z.enum(["true", "false", "1", "0"]).optional()
});

export interface S3Settings {
  endpoint: string;
  region: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
  forcePathStyle: boolean;
}

export interface DriveSettings {
  driver: "local" | "s3";
  localDir: string;
  maxBytes: number;
  urlTtlSeconds: number;
  urlSecret: Buffer;
  s3: S3Settings | null;
}

/**
 * Sin S3_BUCKET + credenciales, los archivos van a disco (DRIVE_DIR, por defecto
 * server/.data/files). En producción DRIVE_URL_SECRET es obligatorio: sin él, las URLs
 * firmadas dejarían de valer en cada reinicio y entre réplicas.
 */
export function loadDriveSettings(env: NodeJS.ProcessEnv, nodeEnv: string): DriveSettings {
  const parsed = envSchema.parse(Object.fromEntries(Object.entries(env).filter(([, value]) => value !== "")));
  if (nodeEnv === "production" && !parsed.DRIVE_URL_SECRET) {
    throw new Error("Definí DRIVE_URL_SECRET (32+ caracteres) para firmar las descargas de Drive.");
  }
  const s3 = parsed.S3_BUCKET && parsed.S3_ACCESS_KEY && parsed.S3_SECRET_KEY
    ? {
        endpoint: parsed.S3_ENDPOINT ?? `https://s3.${parsed.S3_REGION}.amazonaws.com`,
        region: parsed.S3_REGION,
        bucket: parsed.S3_BUCKET,
        accessKey: parsed.S3_ACCESS_KEY,
        secretKey: parsed.S3_SECRET_KEY,
        forcePathStyle: parsed.S3_FORCE_PATH_STYLE ? ["true", "1"].includes(parsed.S3_FORCE_PATH_STYLE) : Boolean(parsed.S3_ENDPOINT)
      }
    : null;
  return {
    driver: s3 ? "s3" : "local",
    localDir: isAbsolute(parsed.DRIVE_DIR) ? parsed.DRIVE_DIR : resolve(serverRoot, parsed.DRIVE_DIR),
    maxBytes: Math.round(parsed.DRIVE_MAX_MB * 1024 * 1024),
    urlTtlSeconds: parsed.DRIVE_URL_TTL_SECONDS,
    urlSecret: parsed.DRIVE_URL_SECRET ? Buffer.from(parsed.DRIVE_URL_SECRET) : randomBytes(32),
    s3
  };
}
