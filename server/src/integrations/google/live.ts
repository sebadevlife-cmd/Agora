import { createSign, randomBytes } from "node:crypto";
import {
  GOOGLE_MIME, GoogleApiError,
  type GCalendarEvent, type GEventInput, type GFile, type GMailMessage, type GoogleApi, type GPerson, type ServiceAccountKey, type TokenSet
} from "./api.ts";
import type { GoogleSettings } from "./settings.ts";

const FILE_FIELDS = "id,name,mimeType,parents,driveId,version,headRevisionId,modifiedTime,webViewLink,size,trashed";

interface RawFile {
  id: string;
  name: string;
  mimeType: string;
  parents?: string[];
  driveId?: string;
  version?: string;
  headRevisionId?: string;
  modifiedTime?: string;
  webViewLink?: string;
  size?: string;
  trashed?: boolean;
}

const toFile = (raw: RawFile): GFile => ({
  id: raw.id,
  name: raw.name,
  mimeType: raw.mimeType,
  parents: raw.parents ?? [],
  driveId: raw.driveId ?? null,
  revisionId: raw.headRevisionId ?? raw.version ?? raw.modifiedTime ?? "",
  modifiedTime: raw.modifiedTime ?? new Date(0).toISOString(),
  webViewLink: raw.webViewLink ?? `https://drive.google.com/file/d/${raw.id}/view`,
  size: raw.size ? Number(raw.size) : null,
  trashed: raw.trashed ?? false
});

const b64url = (value: string | Buffer) => Buffer.from(value).toString("base64url");

function decodeBody(part: { mimeType?: string; body?: { data?: string }; parts?: unknown[] }): { text: string; html: string } {
  let text = "";
  let html = "";
  const walk = (node: { mimeType?: string; body?: { data?: string }; parts?: unknown[] }) => {
    if (node.body?.data) {
      const content = Buffer.from(node.body.data, "base64url").toString("utf8");
      if (node.mimeType === "text/plain") text += content;
      else if (node.mimeType === "text/html") html += content;
    }
    for (const child of (node.parts ?? []) as Array<typeof node>) walk(child);
  };
  walk(part);
  return { text, html };
}

const header = (headers: Array<{ name: string; value: string }> | undefined, name: string) =>
  headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? "";

/** Cliente REST mínimo sobre fetch: sin SDK, con timeout y errores saneados (nunca URL ni token). */
export class LiveGoogle implements GoogleApi {
  readonly mode = "live" as const;

  constructor(private readonly settings: GoogleSettings) {}

  private async call<T>(token: string, method: string, url: string, init: { body?: unknown; raw?: Buffer | string; contentType?: string; accept?: "json" | "text" | "buffer" } = {}): Promise<T> {
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    let body: string | Uint8Array | undefined;
    if (init.raw !== undefined) {
      body = typeof init.raw === "string" ? init.raw : new Uint8Array(init.raw);
      headers["Content-Type"] = init.contentType ?? "application/octet-stream";
    } else if (init.body !== undefined) {
      body = JSON.stringify(init.body);
      headers["Content-Type"] = "application/json";
    }
    const response = await fetch(url.startsWith("http") ? url : `${this.settings.apiBase}${url}`, {
      method, headers, body, redirect: "follow", signal: AbortSignal.timeout(this.settings.timeoutMs)
    }).catch(() => {
      throw new GoogleApiError(503, "google_unreachable", "No pudimos comunicarnos con Google. Probá de nuevo en un momento.");
    });
    if (!response.ok) await this.fail(response);
    if (response.status === 204) return undefined as T;
    if (init.accept === "text") return (await response.text()) as T;
    if (init.accept === "buffer") return Buffer.from(await response.arrayBuffer()) as T;
    const text = await response.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  private async fail(response: Response): Promise<never> {
    let reason = "";
    try {
      const data = (await response.json()) as { error?: { status?: string; errors?: Array<{ reason?: string }> } | string };
      reason = typeof data.error === "string" ? data.error : data.error?.errors?.[0]?.reason ?? data.error?.status ?? "";
    } catch {
      // cuerpo no JSON: no lo exponemos
    }
    const status = response.status;
    if (status === 401) throw new GoogleApiError(401, "google_auth_expired", "La conexión con Google venció. Volvé a conectar tu cuenta.");
    if (status === 403 && /insufficient|scope/i.test(reason)) throw new GoogleApiError(403, "google_insufficient_scope", "Falta un permiso de Google para esta acción.");
    if (status === 403 && /rate|quota/i.test(reason)) throw new GoogleApiError(429, "google_rate_limited", "Google pidió esperar un momento. Lo reintentamos.");
    if (status === 403) throw new GoogleApiError(403, "google_forbidden", "Google no permite esta acción con tu cuenta.");
    if (status === 404) throw new GoogleApiError(404, "google_not_found", "Google no encontró ese elemento o no tenés acceso.");
    if (status === 409) throw new GoogleApiError(409, "google_conflict", "Ese elemento ya existe en Google.");
    if (status === 429) throw new GoogleApiError(429, "google_rate_limited", "Google pidió esperar un momento. Lo reintentamos.");
    if (status >= 500) throw new GoogleApiError(status, "google_unavailable", "Google no está respondiendo. Lo reintentamos.");
    throw new GoogleApiError(status, "google_bad_request", `Google rechazó la solicitud${reason ? ` (${reason})` : ""}.`);
  }

  // --- OAuth ------------------------------------------------------------------

  private oauthClient() {
    if (!this.settings.oauth) throw new GoogleApiError(400, "google_unconfigured", "Falta configurar GOOGLE_CLIENT_ID y GOOGLE_CLIENT_SECRET.");
    return this.settings.oauth;
  }

  authorizeUrl(params: { scopes: string[]; state: string; codeChallenge: string; loginHint?: string; redirectUri: string }): string {
    const query = new URLSearchParams({
      client_id: this.oauthClient().clientId,
      redirect_uri: params.redirectUri,
      response_type: "code",
      scope: params.scopes.join(" "),
      state: params.state,
      code_challenge: params.codeChallenge,
      code_challenge_method: "S256",
      access_type: "offline",
      include_granted_scopes: "true",
      prompt: "consent"
    });
    if (params.loginHint) query.set("login_hint", params.loginHint);
    return `${this.settings.oauthBase}/o/oauth2/v2/auth?${query}`;
  }

  private async token(form: Record<string, string>, url = this.settings.tokenUrl): Promise<TokenSet> {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form),
      signal: AbortSignal.timeout(this.settings.timeoutMs)
    }).catch(() => {
      throw new GoogleApiError(503, "google_unreachable", "No pudimos comunicarnos con Google. Probá de nuevo en un momento.");
    });
    const data = (await response.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; expires_in?: number; scope?: string; error?: string };
    if (!response.ok || !data.access_token) {
      if (data.error === "invalid_grant") throw new GoogleApiError(401, "google_invalid_grant", "Google rechazó la autorización. Volvé a conectar tu cuenta.");
      throw new GoogleApiError(response.status || 400, "google_token_error", `Google no entregó un token${data.error ? ` (${data.error})` : ""}.`);
    }
    return {
      accessToken: data.access_token,
      ...(data.refresh_token ? { refreshToken: data.refresh_token } : {}),
      expiresIn: data.expires_in ?? 3600,
      scopes: (data.scope ?? "").split(" ").filter(Boolean)
    };
  }

  exchangeCode(params: { code: string; codeVerifier: string; redirectUri: string }) {
    const client = this.oauthClient();
    return this.token({
      grant_type: "authorization_code", code: params.code, code_verifier: params.codeVerifier,
      redirect_uri: params.redirectUri, client_id: client.clientId, client_secret: client.clientSecret
    });
  }

  refresh(refreshToken: string) {
    const client = this.oauthClient();
    return this.token({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: client.clientId, client_secret: client.clientSecret });
  }

  /** JWT firmado (RS256) con delegación de dominio: sub = persona en cuyo nombre se actúa. */
  async serviceAccountToken(key: ServiceAccountKey, subject: string, scopes: string[]) {
    const tokenUri = key.token_uri ?? this.settings.tokenUrl;
    const now = Math.floor(Date.now() / 1000);
    const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims = b64url(JSON.stringify({ iss: key.client_email, sub: subject, scope: scopes.join(" "), aud: tokenUri, iat: now, exp: now + 3600 }));
    const signature = createSign("RSA-SHA256").update(`${head}.${claims}`).sign(key.private_key).toString("base64url");
    const set = await this.token({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${head}.${claims}.${signature}` }, tokenUri);
    return { ...set, scopes: set.scopes.length ? set.scopes : scopes };
  }

  async userInfo(accessToken: string) {
    const data = await this.call<{ sub: string; email: string; name?: string }>(accessToken, "GET", "https://openidconnect.googleapis.com/v1/userinfo");
    return { sub: data.sub, email: data.email.toLowerCase(), name: data.name ?? data.email };
  }

  async revoke(token: string) {
    await fetch("https://oauth2.googleapis.com/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token }),
      signal: AbortSignal.timeout(this.settings.timeoutMs)
    }).catch(() => undefined);
  }

  // --- Drive ------------------------------------------------------------------

  async getFile(token: string, fileId: string) {
    try {
      const raw = await this.call<RawFile>(token, "GET", `/drive/v3/files/${encodeURIComponent(fileId)}?supportsAllDrives=true&fields=${FILE_FIELDS}`);
      return raw.trashed ? null : toFile(raw);
    } catch (error) {
      if (error instanceof GoogleApiError && (error.status === 404 || error.code === "google_forbidden")) return null;
      throw error;
    }
  }

  async getSharedDrive(token: string, driveId: string) {
    try {
      const raw = await this.call<{ id: string; name: string }>(token, "GET", `/drive/v3/drives/${encodeURIComponent(driveId)}`);
      return { id: raw.id, name: raw.name };
    } catch (error) {
      if (error instanceof GoogleApiError && error.status === 404) return null;
      throw error;
    }
  }

  private async listFiles(token: string, q: string, driveId?: string | null): Promise<GFile[]> {
    const out: GFile[] = [];
    let pageToken: string | undefined;
    do {
      const params = new URLSearchParams({
        q, pageSize: "200", fields: `nextPageToken,files(${FILE_FIELDS})`,
        supportsAllDrives: "true", includeItemsFromAllDrives: "true",
        ...(driveId ? { corpora: "drive", driveId } : { corpora: "allDrives" }),
        ...(pageToken ? { pageToken } : {})
      });
      const page = await this.call<{ files: RawFile[]; nextPageToken?: string }>(token, "GET", `/drive/v3/files?${params}`);
      out.push(...page.files.map(toFile));
      pageToken = page.nextPageToken;
    } while (pageToken && out.length < 5000);
    return out;
  }

  listChildren(token: string, folderId: string, driveId?: string | null) {
    return this.listFiles(token, `'${folderId.replace(/'/g, "\\'")}' in parents and trashed = false`, driveId);
  }

  async browse(token: string, options: { parentId?: string; query?: string }) {
    const q = options.query
      ? `name contains '${options.query.replace(/'/g, "\\'")}' and trashed = false`
      : `'${(options.parentId ?? "root").replace(/'/g, "\\'")}' in parents and trashed = false`;
    const files = (await this.listFiles(token, q)).slice(0, 200);
    const drives = options.parentId || options.query
      ? []
      : (await this.call<{ drives?: Array<{ id: string; name: string }> }>(token, "GET", "/drive/v3/drives?pageSize=50")).drives ?? [];
    return { files, drives };
  }

  exportFile(token: string, fileId: string, mime: string) {
    return this.call<string>(token, "GET", `/drive/v3/files/${encodeURIComponent(fileId)}/export?mimeType=${encodeURIComponent(mime)}`, { accept: "text" });
  }

  async download(token: string, fileId: string, maxBytes: number) {
    const data = await this.call<Buffer>(token, "GET", `/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`, { accept: "buffer" });
    if (data.length > maxBytes) throw new GoogleApiError(400, "google_file_too_large", "El archivo es demasiado grande para indexarlo.");
    return data;
  }

  async convertToDoc(token: string, fileId: string) {
    const copy = await this.call<{ id: string }>(token, "POST", `/drive/v3/files/${encodeURIComponent(fileId)}/copy?supportsAllDrives=true&fields=id`, {
      body: { mimeType: GOOGLE_MIME.doc, name: `agora-tmp-${randomBytes(4).toString("hex")}` }
    });
    return copy.id;
  }

  async deleteFile(token: string, fileId: string) {
    await this.call(token, "DELETE", `/drive/v3/files/${encodeURIComponent(fileId)}?supportsAllDrives=true`);
  }

  async slideTexts(token: string, presentationId: string) {
    type Shape = { shape?: { text?: { textElements?: Array<{ textRun?: { content?: string } }> } } };
    const data = await this.call<{ slides?: Array<{ objectId: string; pageElements?: Shape[] }> }>(
      token, "GET", `https://slides.googleapis.com/v1/presentations/${encodeURIComponent(presentationId)}?fields=slides(objectId,pageElements(shape(text(textElements(textRun(content))))))`
    );
    return (data.slides ?? []).map((slide) => ({
      objectId: slide.objectId,
      text: (slide.pageElements ?? []).map((el) => (el.shape?.text?.textElements ?? []).map((t) => t.textRun?.content ?? "").join("")).join("\n").trim()
    }));
  }

  async startPageToken(token: string) {
    const data = await this.call<{ startPageToken: string }>(token, "GET", "/drive/v3/changes/startPageToken?supportsAllDrives=true");
    return data.startPageToken;
  }

  async listChanges(token: string, pageToken: string) {
    const params = new URLSearchParams({
      pageToken, pageSize: "500", supportsAllDrives: "true", includeItemsFromAllDrives: "true", includeRemoved: "true",
      fields: `nextPageToken,newStartPageToken,changes(fileId,removed,file(${FILE_FIELDS}))`
    });
    const data = await this.call<{ changes: Array<{ fileId: string; removed?: boolean; file?: RawFile }>; nextPageToken?: string; newStartPageToken?: string }>(
      token, "GET", `/drive/v3/changes?${params}`
    );
    return {
      changes: data.changes.map((change) => ({ fileId: change.fileId, removed: Boolean(change.removed), file: change.file ? toFile(change.file) : null })),
      nextPageToken: data.nextPageToken ?? null,
      newStartPageToken: data.newStartPageToken ?? null
    };
  }

  async watchChanges(token: string, pageToken: string, channel: { id: string; address: string; token: string; expirationMs: number }) {
    const data = await this.call<{ resourceId: string; expiration: string }>(
      token, "POST", `/drive/v3/changes/watch?pageToken=${encodeURIComponent(pageToken)}&supportsAllDrives=true&includeItemsFromAllDrives=true`,
      { body: { id: channel.id, type: "web_hook", address: channel.address, token: channel.token, expiration: String(Date.now() + channel.expirationMs) } }
    );
    return { resourceId: data.resourceId, expiration: data.expiration };
  }

  async stopChannel(token: string, channelId: string, resourceId: string) {
    await this.call(token, "POST", "/drive/v3/channels/stop", { body: { id: channelId, resourceId } }).catch(() => undefined);
  }

  async findByAppProperty(token: string, key: string, value: string) {
    const q = `appProperties has { key='${key.replace(/'/g, "")}' and value='${value.replace(/'/g, "")}' } and trashed = false`;
    const [file] = await this.listFiles(token, q);
    return file ?? null;
  }

  async createFile(token: string, input: { name: string; mimeType: string; parents?: string[]; content?: Buffer; contentType?: string; appProperties?: Record<string, string> }) {
    const metadata = { name: input.name, mimeType: input.mimeType, parents: input.parents, appProperties: input.appProperties };
    if (!input.content) {
      return toFile(await this.call<RawFile>(token, "POST", `/drive/v3/files?supportsAllDrives=true&fields=${FILE_FIELDS}`, { body: metadata }));
    }
    const boundary = `agora${randomBytes(8).toString("hex")}`;
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: ${input.contentType ?? "application/octet-stream"}\r\n\r\n`),
      input.content,
      Buffer.from(`\r\n--${boundary}--`)
    ]);
    return toFile(await this.call<RawFile>(token, "POST", `/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=${FILE_FIELDS}`, {
      raw: body, contentType: `multipart/related; boundary=${boundary}`
    }));
  }

  async updateFileContent(token: string, fileId: string, content: Buffer, contentType: string) {
    return toFile(await this.call<RawFile>(token, "PATCH", `/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=media&supportsAllDrives=true&fields=${FILE_FIELDS}`, {
      raw: content, contentType
    }));
  }

  async share(token: string, fileId: string, email: string, role: "reader" | "commenter" | "writer", notify: boolean) {
    await this.call(token, "POST", `/drive/v3/files/${encodeURIComponent(fileId)}/permissions?supportsAllDrives=true&sendNotificationEmail=${notify}`, {
      body: { type: "user", role, emailAddress: email }
    });
  }

  async writeSlides(token: string, input: { presentationId?: string; title: string; slides: Array<{ title: string; body: string }>; parents?: string[]; appProperties?: Record<string, string> }) {
    let presentationId = input.presentationId;
    const existing = presentationId
      ? await this.call<{ slides?: Array<{ objectId: string }> }>(token, "GET", `https://slides.googleapis.com/v1/presentations/${encodeURIComponent(presentationId)}?fields=slides(objectId)`)
      : null;
    if (!presentationId) {
      const created = await this.createFile(token, { name: input.title, mimeType: GOOGLE_MIME.slides, parents: input.parents, appProperties: input.appProperties });
      presentationId = created.id;
    }
    const current = existing ?? await this.call<{ slides?: Array<{ objectId: string }> }>(token, "GET", `https://slides.googleapis.com/v1/presentations/${encodeURIComponent(presentationId)}?fields=slides(objectId)`);
    const requests: unknown[] = (current.slides ?? []).map((slide) => ({ deleteObject: { objectId: slide.objectId } }));
    input.slides.forEach((slide, index) => {
      const id = `agora_${index}_${randomBytes(3).toString("hex")}`;
      requests.push({
        createSlide: {
          objectId: id, insertionIndex: index,
          slideLayoutReference: { predefinedLayout: "TITLE_AND_BODY" },
          placeholderIdMappings: [
            { layoutPlaceholder: { type: "TITLE", index: 0 }, objectId: `${id}_t` },
            { layoutPlaceholder: { type: "BODY", index: 0 }, objectId: `${id}_b` }
          ]
        }
      });
      if (slide.title) requests.push({ insertText: { objectId: `${id}_t`, text: slide.title } });
      if (slide.body) requests.push({ insertText: { objectId: `${id}_b`, text: slide.body } });
    });
    await this.call(token, "POST", `https://slides.googleapis.com/v1/presentations/${encodeURIComponent(presentationId)}:batchUpdate`, { body: { requests } });
    const file = await this.getFile(token, presentationId);
    if (!file) throw new GoogleApiError(404, "google_not_found", "Google no encontró la presentación recién creada.");
    return file;
  }

  // --- Gmail ------------------------------------------------------------------

  async searchThreads(token: string, query: string, max: number) {
    const list = await this.call<{ threads?: Array<{ id: string; snippet: string }> }>(
      token, "GET", `https://gmail.googleapis.com/gmail/v1/users/me/threads?q=${encodeURIComponent(query)}&maxResults=${max}`
    );
    const out = [];
    for (const item of list.threads ?? []) {
      const thread = await this.call<{ messages?: Array<{ payload?: { headers?: Array<{ name: string; value: string }> } }> }>(
        token, "GET", `https://gmail.googleapis.com/gmail/v1/users/me/threads/${item.id}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date`
      );
      const first = thread.messages?.[0]?.payload?.headers;
      const last = thread.messages?.at(-1)?.payload?.headers;
      out.push({ id: item.id, subject: header(first, "Subject"), snippet: item.snippet, from: header(first, "From"), date: header(last, "Date"), messageCount: thread.messages?.length ?? 0 });
    }
    return out;
  }

  async getThread(token: string, threadId: string) {
    type Raw = { id: string; threadId: string; snippet: string; payload: { headers?: Array<{ name: string; value: string }>; mimeType?: string; body?: { data?: string }; parts?: unknown[] } };
    let data: { id: string; messages?: Raw[] };
    try {
      data = await this.call(token, "GET", `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(threadId)}?format=full`);
    } catch (error) {
      if (error instanceof GoogleApiError && error.status === 404) return null;
      throw error;
    }
    const messages: GMailMessage[] = (data.messages ?? []).map((m) => {
      const { text, html } = decodeBody(m.payload);
      const list = (name: string) => header(m.payload.headers, name).split(",").map((s) => s.trim()).filter(Boolean);
      return {
        id: m.id, threadId: m.threadId, from: header(m.payload.headers, "From"), to: list("To"), cc: list("Cc"),
        subject: header(m.payload.headers, "Subject"), date: header(m.payload.headers, "Date"), snippet: m.snippet,
        body: text || html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()
      };
    });
    return { id: data.id, subject: messages[0]?.subject ?? "", snippet: messages[0]?.snippet ?? "", messages };
  }

  async createDraft(token: string, raw: string, threadId?: string) {
    const data = await this.call<{ id: string; message: { id: string } }>(token, "POST", "https://gmail.googleapis.com/gmail/v1/users/me/drafts", {
      body: { message: { raw: b64url(raw), ...(threadId ? { threadId } : {}) } }
    });
    return { draftId: data.id, messageId: data.message.id };
  }

  async sendMessage(token: string, raw: string, threadId?: string) {
    const data = await this.call<{ id: string; threadId: string }>(token, "POST", "https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
      body: { raw: b64url(raw), ...(threadId ? { threadId } : {}) }
    });
    return { messageId: data.id, threadId: data.threadId };
  }

  async sendDraft(token: string, draftId: string) {
    const data = await this.call<{ id: string; threadId: string }>(token, "POST", "https://gmail.googleapis.com/gmail/v1/users/me/drafts/send", { body: { id: draftId } });
    return { messageId: data.id, threadId: data.threadId };
  }

  // --- Calendar ---------------------------------------------------------------

  private toEvent(raw: { id: string; summary?: string; description?: string; start?: { dateTime?: string; date?: string }; end?: { dateTime?: string; date?: string }; attendees?: Array<{ email: string; responseStatus?: string }>; hangoutLink?: string; conferenceData?: { conferenceId?: string }; htmlLink?: string }): GCalendarEvent {
    return {
      id: raw.id,
      summary: raw.summary ?? "",
      description: raw.description,
      start: raw.start?.dateTime ?? raw.start?.date ?? "",
      end: raw.end?.dateTime ?? raw.end?.date ?? "",
      attendees: (raw.attendees ?? []).map((a) => ({ email: a.email, responseStatus: a.responseStatus })),
      meetUrl: raw.hangoutLink ?? null,
      meetingCode: raw.conferenceData?.conferenceId ?? null,
      htmlLink: raw.htmlLink ?? null
    };
  }

  async listEvents(token: string, options: { timeMin: string; timeMax: string; query?: string; max: number }) {
    const params = new URLSearchParams({ timeMin: options.timeMin, timeMax: options.timeMax, singleEvents: "true", orderBy: "startTime", maxResults: String(options.max) });
    if (options.query) params.set("q", options.query);
    const data = await this.call<{ items?: Parameters<LiveGoogle["toEvent"]>[0][] }>(token, "GET", `https://www.googleapis.com/calendar/v3/calendars/primary/events?${params}`);
    return (data.items ?? []).map((item) => this.toEvent(item));
  }

  async freeBusy(token: string, emails: string[], timeMin: string, timeMax: string) {
    const data = await this.call<{ calendars: Record<string, { busy?: Array<{ start: string; end: string }>; errors?: unknown[] }> }>(
      token, "POST", "https://www.googleapis.com/calendar/v3/freeBusy", { body: { timeMin, timeMax, items: emails.map((id) => ({ id })) } }
    );
    const out: Record<string, Array<{ start: string; end: string }> | null> = {};
    for (const email of emails) {
      const entry = data.calendars[email];
      out[email.toLowerCase()] = !entry || entry.errors?.length ? null : entry.busy ?? [];
    }
    return out;
  }

  async insertEvent(token: string, input: GEventInput, sendUpdates: boolean) {
    const body = {
      id: input.id,
      summary: input.summary,
      description: input.description,
      start: { dateTime: input.start, timeZone: input.timeZone },
      end: { dateTime: input.end, timeZone: input.timeZone },
      attendees: input.attendees.map((email) => ({ email })),
      ...(input.withMeet ? { conferenceData: { createRequest: { requestId: input.requestId, conferenceSolutionKey: { type: "hangoutsMeet" } } } } : {})
    };
    try {
      const raw = await this.call<Parameters<LiveGoogle["toEvent"]>[0]>(token, "POST",
        `https://www.googleapis.com/calendar/v3/calendars/primary/events?conferenceDataVersion=1&sendUpdates=${sendUpdates ? "all" : "none"}`, { body });
      return this.toEvent(raw);
    } catch (error) {
      // Mismo id = mismo paso reintentado: devolvemos el evento ya creado.
      if (error instanceof GoogleApiError && error.code === "google_conflict") {
        return this.toEvent(await this.call(token, "GET", `https://www.googleapis.com/calendar/v3/calendars/primary/events/${input.id}`));
      }
      throw error;
    }
  }

  // --- Meet -------------------------------------------------------------------

  async conferenceRecords(token: string, meetingCode: string) {
    const filter = encodeURIComponent(`space.meeting_code = "${meetingCode.replace(/"/g, "")}"`);
    const data = await this.call<{ conferenceRecords?: Array<{ name: string; startTime: string; endTime?: string }> }>(
      token, "GET", `https://meet.googleapis.com/v2/conferenceRecords?filter=${filter}`
    );
    return (data.conferenceRecords ?? []).map((r) => ({ name: r.name, startTime: r.startTime, endTime: r.endTime ?? null, meetingCode }));
  }

  async participants(token: string, recordName: string) {
    const data = await this.call<{ participants?: Array<{ name: string; earliestStartTime: string; signedinUser?: { displayName?: string }; anonymousUser?: { displayName?: string }; phoneUser?: { displayName?: string } }> }>(
      token, "GET", `https://meet.googleapis.com/v2/${recordName}/participants?pageSize=250`
    );
    return (data.participants ?? []).map((p) => ({
      name: p.name,
      displayName: p.signedinUser?.displayName ?? p.anonymousUser?.displayName ?? p.phoneUser?.displayName ?? "Participante",
      earliestStartTime: p.earliestStartTime
    }));
  }

  async transcriptEntries(token: string, recordName: string) {
    const list = await this.call<{ transcripts?: Array<{ name: string; state?: string; docsDestination?: { document?: string } }> }>(
      token, "GET", `https://meet.googleapis.com/v2/${recordName}/transcripts`
    );
    const transcript = (list.transcripts ?? []).find((t) => t.state !== "STARTED") ?? list.transcripts?.[0];
    if (!transcript) return { transcript: null, docsFileId: null, entries: [] };
    const people = new Map((await this.participants(token, recordName)).map((p) => [p.name, p.displayName]));
    const entries = [];
    let pageToken: string | undefined;
    do {
      const page = await this.call<{ transcriptEntries?: Array<{ participant: string; text: string; startTime: string }>; nextPageToken?: string }>(
        token, "GET", `https://meet.googleapis.com/v2/${transcript.name}/entries?pageSize=1000${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ""}`
      );
      for (const entry of page.transcriptEntries ?? []) {
        entries.push({ participant: people.get(entry.participant) ?? "Participante", text: entry.text, startTime: entry.startTime });
      }
      pageToken = page.nextPageToken;
    } while (pageToken && entries.length < 20_000);
    return { transcript: transcript.name, docsFileId: transcript.docsDestination?.document ?? null, entries };
  }

  async recordings(token: string, recordName: string) {
    const data = await this.call<{ recordings?: Array<{ name: string; driveDestination?: { file?: string; exportUri?: string } }> }>(
      token, "GET", `https://meet.googleapis.com/v2/${recordName}/recordings`
    );
    return (data.recordings ?? []).map((r) => ({ name: r.name, driveFileId: r.driveDestination?.file ?? null, exportUri: r.driveDestination?.exportUri ?? null }));
  }

  // --- People -----------------------------------------------------------------

  async searchPeople(token: string, query: string, max: number) {
    const out: GPerson[] = [];
    type Person = { names?: Array<{ displayName?: string }>; emailAddresses?: Array<{ value?: string }>; organizations?: Array<{ title?: string }> };
    const push = (person: Person, source: GPerson["source"]) => {
      const email = person.emailAddresses?.[0]?.value;
      if (email) out.push({ name: person.names?.[0]?.displayName ?? email, email: email.toLowerCase(), source, ...(person.organizations?.[0]?.title ? { title: person.organizations[0].title } : {}) });
    };
    const contacts = await this.call<{ results?: Array<{ person: Person }> }>(
      token, "GET", `https://people.googleapis.com/v1/people:searchContacts?query=${encodeURIComponent(query)}&pageSize=${max}&readMask=names,emailAddresses,organizations`
    ).catch(() => ({ results: [] }));
    for (const result of contacts.results ?? []) push(result.person, "contact");
    const directory = await this.call<{ people?: Person[] }>(
      token, "GET", `https://people.googleapis.com/v1/people:searchDirectoryPeople?query=${encodeURIComponent(query)}&pageSize=${max}&readMask=names,emailAddresses,organizations&sources=DIRECTORY_SOURCE_TYPE_DOMAIN_PROFILE`
    ).catch(() => ({ people: [] }));
    for (const person of directory.people ?? []) push(person, "directory");
    return out.slice(0, max);
  }
}
