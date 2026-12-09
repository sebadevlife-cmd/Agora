import { createHash, createHmac } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, rename, rm, copyFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import type { DriveSettings, S3Settings } from "./settings.ts";

export interface StoredObjectMeta {
  mime: string;
  size: number;
}

export interface DownloadOptions {
  expiresInSeconds: number;
  filename: string;
  mime: string;
  disposition: "inline" | "attachment";
}

/** Dónde vive el contenido de los archivos. La metadata queda siempre en drive_file. */
export interface StorageDriver {
  readonly kind: "local" | "s3";
  /** Mueve (o sube) un archivo temporal ya escrito y verificado bajo key. */
  putFile(key: string, tmpPath: string, meta: StoredObjectMeta): Promise<void>;
  read(key: string): Promise<Readable>;
  remove(key: string): Promise<void>;
  /** URL firmada del propio proveedor (S3). null: la API firma y sirve la descarga. */
  presignDownload(key: string, options: DownloadOptions): Promise<string | null>;
}

// --- Disco local ---------------------------------------------------------------

export function localStorage(root: string): StorageDriver {
  const base = resolve(root);
  const pathOf = (key: string) => {
    const target = resolve(base, ...key.split("/"));
    if (!target.startsWith(base + sep)) throw new Error("Clave de almacenamiento inválida.");
    return target;
  };
  return {
    kind: "local",
    async putFile(key, tmpPath) {
      const target = pathOf(key);
      await mkdir(dirname(target), { recursive: true });
      try {
        await rename(tmpPath, target);
      } catch (error) {
        // Distinto volumen que el temporal: copiar y borrar.
        if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
        await copyFile(tmpPath, target);
        await rm(tmpPath, { force: true });
      }
    },
    async read(key) {
      return createReadStream(pathOf(key));
    },
    async remove(key) {
      await rm(pathOf(key), { force: true });
    },
    async presignDownload() {
      return null;
    }
  };
}

// --- S3 compatible (AWS, MinIO, R2...) con firmas SigV4 por query string -----------

const rfc3986 = (value: string) =>
  encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);

const hmac = (key: Buffer | string, data: string) => createHmac("sha256", key).update(data).digest();
const sha256Hex = (data: string) => createHash("sha256").update(data).digest("hex");

export interface PresignInput {
  method: "GET" | "PUT" | "DELETE";
  key: string;
  expiresInSeconds: number;
  query?: Record<string, string>;
  now?: Date;
}

/** URL prefirmada SigV4 (UNSIGNED-PAYLOAD), válida para GET, PUT y DELETE de un objeto. */
export function presignS3(s3: S3Settings, input: PresignInput): string {
  const endpoint = new URL(s3.endpoint);
  const encodedKey = input.key.split("/").map(rfc3986).join("/");
  const host = s3.forcePathStyle ? endpoint.host : `${s3.bucket}.${endpoint.host}`;
  const path = s3.forcePathStyle ? `/${rfc3986(s3.bucket)}/${encodedKey}` : `/${encodedKey}`;
  const now = input.now ?? new Date();
  const amzDate = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const day = amzDate.slice(0, 8);
  const scope = `${day}/${s3.region}/s3/aws4_request`;
  const params: Record<string, string> = {
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${s3.accessKey}/${scope}`,
    "X-Amz-Date": amzDate,
    "X-Amz-Expires": String(input.expiresInSeconds),
    "X-Amz-SignedHeaders": "host",
    ...input.query
  };
  const canonicalQuery = Object.keys(params)
    .sort()
    .map((name) => `${rfc3986(name)}=${rfc3986(params[name]!)}`)
    .join("&");
  const canonicalRequest = [input.method, path, canonicalQuery, `host:${host}`, "", "host", "UNSIGNED-PAYLOAD"].join("\n");
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${s3.secretKey}`, day), s3.region), "s3"), "aws4_request");
  const signature = createHmac("sha256", signingKey).update(stringToSign).digest("hex");
  return `${endpoint.protocol}//${host}${path}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

export function contentDisposition(disposition: "inline" | "attachment", filename: string): string {
  const fallback = filename.replace(/[^\x20-\x7e]|["\\]/g, "_");
  return `${disposition}; filename="${fallback}"; filename*=UTF-8''${rfc3986(filename)}`;
}

export function s3Storage(s3: S3Settings): StorageDriver {
  const call = async (method: PresignInput["method"], key: string, body?: Buffer, mime?: string) => {
    const url = presignS3(s3, { method, key, expiresInSeconds: 300 });
    const res = await fetch(url, { method, ...(body ? { body, headers: { "content-type": mime ?? "application/octet-stream" } } : {}) });
    if (!res.ok && !(method === "DELETE" && res.status === 404)) {
      throw new Error(`S3 respondió ${res.status} a ${method} ${key}`);
    }
    return res;
  };
  return {
    kind: "s3",
    async putFile(key, tmpPath, meta) {
      await call("PUT", key, await readFile(tmpPath), meta.mime);
      await rm(tmpPath, { force: true });
    },
    async read(key) {
      const res = await call("GET", key);
      if (!res.body) throw new Error("S3 devolvió un cuerpo vacío.");
      return Readable.fromWeb(res.body as import("node:stream/web").ReadableStream);
    },
    async remove(key) {
      await call("DELETE", key);
    },
    async presignDownload(key, options) {
      return presignS3(s3, {
        method: "GET",
        key,
        expiresInSeconds: options.expiresInSeconds,
        query: {
          "response-content-disposition": contentDisposition(options.disposition, options.filename),
          "response-content-type": options.mime
        }
      });
    }
  };
}

export function createStorage(settings: DriveSettings): StorageDriver {
  return settings.s3 ? s3Storage(settings.s3) : localStorage(settings.localDir);
}

export const storageKey = (orgId: string, roomId: string, fileId: string) => join(orgId, roomId, fileId).split(sep).join("/");
