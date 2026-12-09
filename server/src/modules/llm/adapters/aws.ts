import { createHash, createHmac } from "node:crypto";

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data).digest();
const rfc3986 = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export interface SignInput {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
  region: string;
  service: string;
  credentials: AwsCredentials;
  date?: Date;
}

/**
 * Firma AWS Signature Version 4. Para servicios que no son S3, cada segmento del path
 * ya codificado se vuelve a codificar (p. ej. ":" en un modelId → %3A → %253A).
 */
export function signV4(input: SignInput): Record<string, string> {
  const url = new URL(input.url);
  const amzDate = (input.date ?? new Date()).toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.headers ?? {})) headers[name.toLowerCase()] = value;
  headers.host = url.host;
  headers["x-amz-date"] = amzDate;
  if (input.credentials.sessionToken) headers["x-amz-security-token"] = input.credentials.sessionToken;

  const canonicalUri = url.pathname === "" ? "/" : url.pathname.split("/").map((segment) => rfc3986(segment)).join("/");
  const canonicalQuery = [...url.searchParams.entries()]
    .map(([key, value]) => [rfc3986(key), rfc3986(value)] as const)
    .sort(([a, av], [b, bv]) => (a === b ? (av < bv ? -1 : 1) : a < b ? -1 : 1))
    .map(([key, value]) => `${key}=${value}`)
    .join("&");
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((name) => `${name}:${headers[name]!.trim().replace(/\s+/g, " ")}\n`).join("");
  const signedHeaders = names.join(";");
  const canonicalRequest = [input.method.toUpperCase(), canonicalUri, canonicalQuery, canonicalHeaders, signedHeaders, sha256(input.body ?? "")].join("\n");
  const scope = `${dateStamp}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonicalRequest)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${input.credentials.secretAccessKey}`, dateStamp), input.region), input.service), "aws4_request");
  const signature = createHmac("sha256", key).update(stringToSign).digest("hex");
  return {
    ...headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  };
}

// --- application/vnd.amazon.eventstream ----------------------------------------

export interface EventStreamMessage {
  headers: Record<string, string | number | boolean>;
  payload: Buffer;
}

function readHeaders(buffer: Buffer): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  let offset = 0;
  while (offset < buffer.length) {
    const nameLength = buffer.readUInt8(offset);
    offset += 1;
    const name = buffer.subarray(offset, offset + nameLength).toString("utf8");
    offset += nameLength;
    const type = buffer.readUInt8(offset);
    offset += 1;
    switch (type) {
      case 0: out[name] = true; break;
      case 1: out[name] = false; break;
      case 2: out[name] = buffer.readInt8(offset); offset += 1; break;
      case 3: out[name] = buffer.readInt16BE(offset); offset += 2; break;
      case 4: out[name] = buffer.readInt32BE(offset); offset += 4; break;
      case 5: case 8: out[name] = Number(buffer.readBigInt64BE(offset)); offset += 8; break;
      case 6: case 7: {
        const length = buffer.readUInt16BE(offset);
        offset += 2;
        out[name] = type === 7 ? buffer.subarray(offset, offset + length).toString("utf8") : buffer.subarray(offset, offset + length).toString("base64");
        offset += length;
        break;
      }
      case 9: out[name] = buffer.subarray(offset, offset + 16).toString("hex"); offset += 16; break;
      default: return out;
    }
  }
  return out;
}

/** Decodifica los mensajes binarios de ConverseStream a medida que llegan los bytes. */
export async function* decodeEventStream(source: AsyncIterable<Uint8Array>): AsyncGenerator<EventStreamMessage> {
  let buffer = Buffer.alloc(0);
  for await (const chunk of source) {
    buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
    while (buffer.length >= 12) {
      const total = buffer.readUInt32BE(0);
      if (buffer.length < total) break;
      const headersLength = buffer.readUInt32BE(4);
      const headers = readHeaders(buffer.subarray(12, 12 + headersLength));
      const payload = buffer.subarray(12 + headersLength, total - 4);
      yield { headers, payload: Buffer.from(payload) };
      buffer = buffer.subarray(total);
    }
  }
}

/** Codifica un mensaje (para tests y mocks). Los CRC se dejan en cero: el decodificador no los valida. */
export function encodeEventStream(headers: Record<string, string>, payload: unknown): Buffer {
  const headerParts = Object.entries(headers).map(([name, value]) => {
    const nameBuffer = Buffer.from(name, "utf8");
    const valueBuffer = Buffer.from(value, "utf8");
    const head = Buffer.alloc(1 + nameBuffer.length + 1 + 2);
    head.writeUInt8(nameBuffer.length, 0);
    nameBuffer.copy(head, 1);
    head.writeUInt8(7, 1 + nameBuffer.length);
    head.writeUInt16BE(valueBuffer.length, 2 + nameBuffer.length);
    return Buffer.concat([head, valueBuffer]);
  });
  const headerBuffer = Buffer.concat(headerParts);
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const total = 12 + headerBuffer.length + body.length + 4;
  const prelude = Buffer.alloc(12);
  prelude.writeUInt32BE(total, 0);
  prelude.writeUInt32BE(headerBuffer.length, 4);
  return Buffer.concat([prelude, headerBuffer, body, Buffer.alloc(4)]);
}
