import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as rooms from "../src/modules/rooms/service.ts";
import { presignS3 } from "../src/modules/drive/storage.ts";
import { createTestContext, type TestContext } from "./helpers.ts";

let t: TestContext;
let dir: string;
const cookies: Record<string, string> = {};

function multipart(name: string, mime: string, content: Buffer | string) {
  const boundary = "----agora" + Math.random().toString(16).slice(2);
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${mime}\r\n\r\n`),
    Buffer.from(content),
    Buffer.from(`\r\n--${boundary}--\r\n`)
  ]);
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

const upload = (who: string, roomId: string, name: string, content: Buffer | string, mime = "text/plain", query = "") => {
  const { body, contentType } = multipart(name, mime, content);
  return t.app.inject({
    method: "POST",
    url: `/api/v1/rooms/${roomId}/drive/files${query}`,
    payload: body,
    headers: { cookie: cookies[who]!, "content-type": contentType }
  });
};
const get = (who: string | null, url: string) =>
  t.app.inject({ method: "GET", url: url.startsWith("/api/") ? url : `/api/v1${url}`, headers: who ? { cookie: cookies[who]! } : {} });

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "agora-drive-test-"));
  process.env.DRIVE_DIR = dir;
  process.env.DRIVE_MAX_MB = "0.05";
  process.env.DRIVE_URL_TTL_SECONDS = "60";
  t = await createTestContext();
  for (const who of ["seba", "julia", "vale", "ana"]) cookies[who] = await t.login(who);
});
afterAll(async () => {
  await t.close();
  delete process.env.DRIVE_DIR;
  delete process.env.DRIVE_MAX_MB;
  delete process.env.DRIVE_URL_TTL_SECONDS;
  await rm(dir, { recursive: true, force: true });
});
afterEach(() => vi.restoreAllMocks());

describe("Drive", () => {
  let fileId: string;
  const content = "Brief de lanzamiento\nObjetos para habitar.";

  it("sube un archivo por multipart, calcula el sha256 y lo guarda en disco", async () => {
    const res = await upload("seba", t.seed.rooms.forma!, "brief.txt", content, "text/plain", "?folder=Briefs");
    expect(res.statusCode).toBe(201);
    const { file } = res.json();
    fileId = file.id;
    expect(file).toMatchObject({
      name: "brief.txt", mime: "text/plain", folder: "Briefs", size: Buffer.byteLength(content),
      sha256: createHash("sha256").update(content).digest("hex"),
      uploadedBy: { type: "human", id: t.seed.users.seba }
    });
    expect(existsSync(join(dir, t.seed.orgId, t.seed.rooms.forma!, file.id))).toBe(true);

    const list = (await get("julia", `/rooms/${t.seed.rooms.forma}/drive/files`)).json();
    expect(list.files.map((f: { id: string }) => f.id)).toContain(file.id);
    expect(list.folders).toEqual([{ folder: "Briefs", count: 1 }]);

    const [event] = await t.db.query<{ payload: { file: { id: string } } }>(
      "SELECT payload FROM event_outbox WHERE type = 'drive.file_added' AND room_id = $1", [t.seed.rooms.forma]
    );
    expect(event?.payload.file.id).toBe(file.id);
  });

  it("entrega URLs firmadas de vida corta que vencen y no se pueden alterar", async () => {
    const signed = await get("julia", `/rooms/${t.seed.rooms.forma}/drive/files/${fileId}/url?disposition=inline`);
    expect(signed.statusCode).toBe(200);
    const { url, expiresAt } = signed.json();
    expect(url).toMatch(new RegExp(`^/api/v1/drive/download/${fileId}\\?`));
    expect(new Date(expiresAt).getTime() - Date.now()).toBeLessThanOrEqual(61_000);

    const ok = await get(null, url);
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toBe(content);
    expect(ok.headers["content-disposition"]).toContain("inline");
    expect(ok.headers["x-content-type-options"]).toBe("nosniff");

    expect((await get(null, url.replace("disposition=inline", "disposition=attachment"))).statusCode).toBe(403);
    expect((await get(null, url.replace(/sig=[^&]+/, "sig=falsa"))).statusCode).toBe(403);
    const exp = Number(new URL(url, "http://x").searchParams.get("exp"));
    expect((await get(null, url.replace(`exp=${exp}`, `exp=${exp + 3600}`))).statusCode).toBe(403);

    vi.spyOn(Date, "now").mockReturnValue((exp + 1) * 1000);
    const expired = await get(null, url);
    expect(expired.statusCode).toBe(410);
    expect(expired.json().error.code).toBe("link_expired");
  });

  it("la descarga con sesión redirige a una URL firmada y fuerza attachment en tipos peligrosos", async () => {
    const html = await upload("seba", t.seed.rooms.forma!, "pagina.html", "<script>alert(1)</script>", "text/html");
    const { url } = (await get("seba", `/rooms/${t.seed.rooms.forma}/drive/files/${html.json().file.id}/url?disposition=inline`)).json();
    expect(url).toContain("disposition=attachment");
    const redirect = await get("seba", `/rooms/${t.seed.rooms.forma}/drive/files/${fileId}/download`);
    expect(redirect.statusCode).toBe(302);
    expect(redirect.headers.location).toContain(`/api/v1/drive/download/${fileId}`);
  });

  it("aísla por organización y por sala con 404, y exige escritura para subir", async () => {
    expect((await get("ana", `/rooms/${t.seed.rooms.forma}/drive/files`)).statusCode).toBe(404);
    expect((await get("ana", `/rooms/${t.seed.rooms.forma}/drive/files/${fileId}`)).statusCode).toBe(404);
    expect((await get("ana", `/rooms/${t.seed.rooms.operaciones}/drive/files/${fileId}`)).statusCode).toBe(404);
    expect((await get("ana", `/rooms/${t.seed.rooms.operaciones}/drive/files/${fileId}/url`)).statusCode).toBe(404);
    expect((await upload("ana", t.seed.rooms.forma!, "x.txt", "x")).statusCode).toBe(404);
    expect((await get("vale", `/rooms/${t.seed.rooms.forma}/drive/files`)).statusCode).toBe(404);
    // Un archivo de otra sala de la misma organización tampoco aparece por otra ruta.
    expect((await get("seba", `/rooms/${t.seed.rooms.marketing}/drive/files/${fileId}`)).statusCode).toBe(404);

    await rooms.addMembers(t.db, t.actor("seba"), t.seed.rooms.forma!, [{ type: "human", id: t.seed.users.vale!, role: "viewer" }]);
    expect((await get("vale", `/rooms/${t.seed.rooms.forma}/drive/files`)).statusCode).toBe(200);
    expect((await upload("vale", t.seed.rooms.forma!, "x.txt", "x")).statusCode).toBe(403);
  });

  it("rechaza archivos más grandes que el límite con 413 y sin dejar restos", async () => {
    const before = (await get("seba", `/rooms/${t.seed.rooms.forma}/drive/files`)).json().files.length;
    const res = await upload("seba", t.seed.rooms.forma!, "grande.bin", Buffer.alloc(80 * 1024, 1), "application/octet-stream");
    expect(res.statusCode).toBe(413);
    expect(res.json().error.code).toBe("file_too_large");
    expect((await get("seba", `/rooms/${t.seed.rooms.forma}/drive/files`)).json().files.length).toBe(before);
  });

  it("los adjuntos de mensajes referencian archivos de Drive de la misma sala", async () => {
    const post = (who: string, roomId: string, attachments: unknown[]) =>
      t.app.inject({
        method: "POST",
        url: `/api/v1/rooms/${roomId}/messages`,
        payload: { text: "Va el brief", attachments },
        headers: { cookie: cookies[who]!, "idempotency-key": `k-${Math.random()}` }
      });
    const ok = await post("julia", t.seed.rooms.forma!, [{ name: "lo que diga el cliente", fileId }]);
    expect(ok.statusCode).toBe(201);
    expect(ok.json().message.attachments).toEqual([{ kind: "drive_file", fileId, name: "brief.txt", mimeType: "text/plain", size: Buffer.byteLength(content) }]);
    expect((await get("julia", `/rooms/${t.seed.rooms.forma}/drive/files/${fileId}`)).json().file.messageId).toBe(ok.json().message.id);

    expect((await post("seba", t.seed.rooms.marketing!, [{ name: "ajeno", fileId }])).statusCode).toBe(400);
    expect((await post("seba", t.seed.rooms.forma!, [{ name: "inventado", fileId: "00000000-0000-7000-8000-000000000000" }])).statusCode).toBe(400);
  });

  it("comparte un archivo en la conversación", async () => {
    const res = await t.app.inject({
      method: "POST",
      url: `/api/v1/rooms/${t.seed.rooms.forma}/drive/files/${fileId}/share`,
      payload: { text: "Miren esto", idempotencyKey: "share-1" },
      headers: { cookie: cookies.seba! }
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().message).toMatchObject({ text: "Miren esto", attachments: [{ kind: "drive_file", fileId }] });
  });

  it("borra: sólo quien subió o quien es dueño; después el enlace firmado deja de servir", async () => {
    const { url } = (await get("seba", `/rooms/${t.seed.rooms.forma}/drive/files/${fileId}/url`)).json();
    const remove = (who: string) =>
      t.app.inject({ method: "DELETE", url: `/api/v1/rooms/${t.seed.rooms.forma}/drive/files/${fileId}`, headers: { cookie: cookies[who]! } });
    expect((await remove("julia")).statusCode).toBe(403);
    expect((await remove("seba")).statusCode).toBe(204);
    expect((await get("seba", `/rooms/${t.seed.rooms.forma}/drive/files/${fileId}`)).statusCode).toBe(404);
    expect((await get(null, url)).statusCode).toBe(404);
    expect(existsSync(join(dir, t.seed.orgId, t.seed.rooms.forma!, fileId))).toBe(false);
    const [event] = await t.db.query("SELECT 1 FROM event_outbox WHERE type = 'drive.file_removed' AND payload->>'fileId' = $1", [fileId]);
    expect(event).toBeTruthy();
  });

  it("la instantánea de la sala incluye los archivos", async () => {
    const snapshot = (await get("seba", `/rooms/${t.seed.rooms.forma}/snapshot`)).json().snapshot;
    expect(Array.isArray(snapshot.drive.files)).toBe(true);
    expect(snapshot.drive.files.some((f: { name: string }) => f.name === "pagina.html")).toBe(true);
  });
});

describe("firmas S3", () => {
  it("coincide con el ejemplo de URL prefirmada de la documentación de AWS", () => {
    const url = presignS3(
      {
        endpoint: "https://s3.amazonaws.com", region: "us-east-1", bucket: "examplebucket",
        accessKey: "AKIAIOSFODNN7EXAMPLE", secretKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", forcePathStyle: false
      },
      { method: "GET", key: "test.txt", expiresInSeconds: 86400, now: new Date("2013-05-24T00:00:00Z") }
    );
    expect(url.startsWith("https://examplebucket.s3.amazonaws.com/test.txt?")).toBe(true);
    expect(url).toContain("X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404");
  });
});
