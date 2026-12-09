import { createHash, randomBytes } from "node:crypto";
import {
  GOOGLE_MIME, GoogleApiError, googleNotFound,
  type GCalendarEvent, type GChange, type GFile, type GMailThread, type GoogleApi, type GPerson, type GTranscriptEntry, type TokenSet
} from "./api.ts";
import { featureScopes, IDENTITY_SCOPES } from "./scopes.ts";

/**
 * Google falso en memoria para demos y tests sin red. Respeta lo importante del real:
 * permisos por persona (heredados de carpetas y unidades compartidas), scopes por token,
 * PKCE en el intercambio de código, Changes API con pageToken y archivos convertidos.
 */

interface FakeFile {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  driveId: string | null;
  owner: string;
  readers: Set<string>;
  writers: Set<string>;
  /** Docs: markdown. Sheets: CSV. PDF: páginas separadas por \f. Texto: tal cual. */
  content: string;
  slides?: Array<{ objectId: string; text: string }>;
  version: number;
  modifiedTime: string;
  trashed: boolean;
  appProperties: Record<string, string>;
}

interface FakeToken {
  email: string;
  scopes: string[];
  expiresAt: number;
}

interface FakeCode {
  email: string;
  scopes: string[];
  challenge: string;
  redirectUri: string;
}

interface FakeEvent extends GCalendarEvent {
  owner: string;
}

const DOMAIN = "estudionorte.test";
const day = (offsetDays: number, hour: number, minute = 0) => {
  const base = new Date();
  base.setUTCHours(0, 0, 0, 0);
  return new Date(base.getTime() + offsetDays * 86_400_000 + (hour * 60 + minute) * 60_000).toISOString();
};

const fileUrl = (file: Pick<FakeFile, "id" | "mimeType">) => {
  if (file.mimeType === GOOGLE_MIME.doc) return `https://docs.google.com/document/d/${file.id}/edit`;
  if (file.mimeType === GOOGLE_MIME.sheet) return `https://docs.google.com/spreadsheets/d/${file.id}/edit`;
  if (file.mimeType === GOOGLE_MIME.slides) return `https://docs.google.com/presentation/d/${file.id}/edit`;
  if (file.mimeType === GOOGLE_MIME.folder) return `https://drive.google.com/drive/folders/${file.id}`;
  return `https://drive.google.com/file/d/${file.id}/view`;
};

const stripHtml = (html: string) => html
  .replace(/<h([1-6])[^>]*>/gi, (_m, level: string) => `\n${"#".repeat(Number(level))} `)
  .replace(/<\/(p|h[1-6]|li|div|tr)>/gi, "\n")
  .replace(/<li[^>]*>/gi, "- ")
  .replace(/<br\s*\/?>/gi, "\n")
  .replace(/<[^>]+>/g, "")
  .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#39;/g, "'")
  .replace(/\n{3,}/g, "\n\n")
  .trim();

export class FakeGoogle implements GoogleApi {
  readonly mode = "mock" as const;
  readonly users = new Set<string>();
  readonly files = new Map<string, FakeFile>();
  readonly drives = new Map<string, { id: string; name: string; members: Set<string> }>();
  readonly threads = new Map<string, GMailThread & { owner: string }>();
  readonly drafts = new Map<string, { owner: string; raw: string; threadId?: string }>();
  readonly sent: Array<{ owner: string; raw: string; threadId?: string }> = [];
  readonly events = new Map<string, FakeEvent>();
  readonly conferences = new Map<string, { name: string; meetingCode: string; startTime: string; endTime: string; attendees: string[]; entries: GTranscriptEntry[] }>();
  readonly contacts = new Map<string, GPerson[]>();
  readonly directory: GPerson[] = [];
  readonly channels = new Map<string, { email: string; token: string; address: string }>();
  /** Todo token emitido (para verificar en tests que nunca se filtren). */
  readonly issuedTokens = new Set<string>();
  private readonly tokens = new Map<string, FakeToken>();
  private readonly refreshTokens = new Map<string, { email: string; scopes: string[] }>();
  private readonly codes = new Map<string, FakeCode>();
  private readonly changeLog: Array<{ seq: number; fileId: string; audience: Set<string> }> = [];
  private seq = 1;
  private counter = 0;

  constructor(options: { fixtures?: boolean } = {}) {
    if (options.fixtures !== false) this.loadFixtures();
  }

  private nextId(prefix: string) {
    this.counter += 1;
    return `${prefix}${this.counter.toString(36)}${randomBytes(4).toString("hex")}`;
  }

  // --- OAuth ------------------------------------------------------------------

  authorizeUrl(params: { scopes: string[]; state: string; codeChallenge: string; loginHint?: string; redirectUri: string }): string {
    const query = new URLSearchParams({
      redirect_uri: params.redirectUri,
      state: params.state,
      code_challenge: params.codeChallenge,
      code_challenge_method: "S256",
      scope: params.scopes.join(" "),
      login_hint: params.loginHint ?? ""
    });
    return `/api/v1/integrations/google/mock/consent?${query}`;
  }

  /** Lo que haría la pantalla de consentimiento de Google: emite un código atado al challenge. */
  consent(params: { email: string; scopes: string[]; challenge: string; redirectUri: string }): string {
    const code = `mock-code-${randomBytes(12).toString("hex")}`;
    this.users.add(params.email.toLowerCase());
    this.codes.set(code, { ...params, email: params.email.toLowerCase() });
    return code;
  }

  private issue(email: string, scopes: string[], withRefresh: boolean): TokenSet {
    const accessToken = `ya29.mock-${randomBytes(18).toString("base64url")}`;
    this.tokens.set(accessToken, { email, scopes, expiresAt: Date.now() + 3600_000 });
    this.issuedTokens.add(accessToken);
    const set: TokenSet = { accessToken, expiresIn: 3600, scopes };
    if (withRefresh) {
      const refreshToken = `1//mock-refresh-${randomBytes(18).toString("base64url")}`;
      this.refreshTokens.set(refreshToken, { email, scopes });
      this.issuedTokens.add(refreshToken);
      set.refreshToken = refreshToken;
    }
    return set;
  }

  async exchangeCode(params: { code: string; codeVerifier: string; redirectUri: string }): Promise<TokenSet> {
    const entry = this.codes.get(params.code);
    this.codes.delete(params.code);
    const challenge = createHash("sha256").update(params.codeVerifier).digest("base64url");
    if (!entry || entry.challenge !== challenge || entry.redirectUri !== params.redirectUri) {
      throw new GoogleApiError(400, "google_invalid_grant", "Google rechazó el código de autorización.");
    }
    return this.issue(entry.email, entry.scopes, true);
  }

  async refresh(refreshToken: string): Promise<TokenSet> {
    const entry = this.refreshTokens.get(refreshToken);
    if (!entry) throw new GoogleApiError(401, "google_auth_expired", "La conexión con Google venció. Volvé a conectar tu cuenta.");
    return this.issue(entry.email, entry.scopes, false);
  }

  async serviceAccountToken(key: { client_email: string }, subject: string, scopes: string[]): Promise<TokenSet> {
    const email = subject.toLowerCase();
    if (!key.client_email || !email.endsWith(`@${DOMAIN}`)) {
      throw new GoogleApiError(403, "google_delegation_denied", "La cuenta de servicio no puede actuar en nombre de esa persona.");
    }
    this.users.add(email);
    return this.issue(email, [...IDENTITY_SCOPES, ...scopes], false);
  }

  async userInfo(accessToken: string) {
    const { email } = this.auth(accessToken, []);
    return { sub: `sub-${createHash("sha256").update(email).digest("hex").slice(0, 16)}`, email, name: email.split("@")[0]! };
  }

  async revoke(token: string): Promise<void> {
    const refresh = this.refreshTokens.get(token);
    this.refreshTokens.delete(token);
    this.tokens.delete(token);
    if (refresh) for (const [key, value] of this.tokens) if (value.email === refresh.email) this.tokens.delete(key);
  }

  private auth(token: string, required: readonly string[]): FakeToken {
    const entry = this.tokens.get(token);
    if (!entry || entry.expiresAt < Date.now()) throw new GoogleApiError(401, "google_auth_expired", "La conexión con Google venció. Volvé a conectar tu cuenta.");
    const has = new Set(entry.scopes);
    const ok = required.length === 0 || required.some((scope) => has.has(scope));
    if (!ok) throw new GoogleApiError(403, "google_insufficient_scope", "Falta un permiso de Google para esta acción.");
    return entry;
  }

  private driveRead(token: string) {
    return this.auth(token, [...featureScopes.drive_read, ...featureScopes.drive_write]).email;
  }

  // --- Drive: permisos --------------------------------------------------------

  private canAccess(email: string, file: FakeFile, write = false, depth = 0): boolean {
    if (file.trashed || depth > 30) return false;
    if (file.owner === email || file.writers.has(email) || (!write && file.readers.has(email))) return true;
    if (file.driveId && this.drives.get(file.driveId)?.members.has(email)) return true;
    return file.parents.some((parentId) => {
      const parent = this.files.get(parentId);
      return parent ? this.canAccess(email, parent, write, depth + 1) : false;
    });
  }

  private audience(file: FakeFile): Set<string> {
    return new Set([...this.users].filter((email) => this.canAccess(email, file)));
  }

  private descendants(fileId: string): FakeFile[] {
    const out: FakeFile[] = [];
    for (const file of this.files.values()) if (file.parents.includes(fileId)) out.push(file, ...this.descendants(file.id));
    return out;
  }

  /** Registra el cambio para quienes tenían o tienen acceso (antes y después de mutar). */
  private mutate(file: FakeFile, fn: () => void) {
    const affected = [file, ...this.descendants(file.id)];
    const before = new Map(affected.map((item) => [item.id, this.audience(item)]));
    fn();
    for (const item of affected) {
      const audience = new Set([...(before.get(item.id) ?? []), ...this.audience(item)]);
      this.changeLog.push({ seq: this.seq++, fileId: item.id, audience });
    }
  }

  private toGFile(file: FakeFile): GFile {
    return {
      id: file.id,
      name: file.name,
      mimeType: file.mimeType,
      parents: [...file.parents],
      driveId: file.driveId,
      revisionId: String(file.version),
      modifiedTime: file.modifiedTime,
      webViewLink: fileUrl(file),
      size: file.mimeType.startsWith("application/vnd.google-apps") ? null : Buffer.byteLength(file.content),
      trashed: file.trashed
    };
  }

  private visible(token: string, fileId: string, write = false): FakeFile {
    const email = this.driveRead(token);
    const file = this.files.get(fileId);
    if (!file || !this.canAccess(email, file, write)) throw googleNotFound();
    return file;
  }

  // --- Drive: lectura ---------------------------------------------------------

  async getFile(token: string, fileId: string): Promise<GFile | null> {
    const email = this.driveRead(token);
    const file = this.files.get(fileId);
    return file && this.canAccess(email, file) ? this.toGFile(file) : null;
  }

  async getSharedDrive(token: string, driveId: string) {
    const email = this.driveRead(token);
    const drive = this.drives.get(driveId);
    return drive && drive.members.has(email) ? { id: drive.id, name: drive.name } : null;
  }

  async listChildren(token: string, folderId: string): Promise<GFile[]> {
    const email = this.driveRead(token);
    return [...this.files.values()]
      .filter((file) => file.parents.includes(folderId) && this.canAccess(email, file))
      .map((file) => this.toGFile(file));
  }

  async browse(token: string, options: { parentId?: string; query?: string }) {
    const email = this.driveRead(token);
    const files = [...this.files.values()].filter((file) => {
      if (!this.canAccess(email, file)) return false;
      if (options.query) return file.name.toLowerCase().includes(options.query.toLowerCase());
      if (options.parentId) return file.parents.includes(options.parentId);
      // "Raíz": lo que la persona ve sin ver la carpeta contenedora.
      return file.parents.every((parentId) => {
        const parent = this.files.get(parentId);
        return !parent || !this.canAccess(email, parent);
      }) && !file.driveId;
    });
    const drives = [...this.drives.values()].filter((drive) => drive.members.has(email)).map(({ id, name }) => ({ id, name }));
    return { files: files.map((file) => this.toGFile(file)), drives: options.parentId || options.query ? [] : drives };
  }

  async exportFile(token: string, fileId: string, mime: string): Promise<string> {
    const file = this.visible(token, fileId);
    if (file.mimeType === GOOGLE_MIME.doc) {
      return mime === "text/markdown" ? file.content : file.content.replace(/^#+\s*/gm, "");
    }
    if (file.mimeType === GOOGLE_MIME.sheet && mime === "text/csv") return file.content;
    if (file.mimeType === GOOGLE_MIME.slides && mime === "text/plain") return (file.slides ?? []).map((slide) => slide.text).join("\n\n");
    throw new GoogleApiError(400, "google_export_unsupported", "Google no puede exportar ese archivo en ese formato.");
  }

  async download(token: string, fileId: string, maxBytes: number): Promise<Buffer> {
    const file = this.visible(token, fileId);
    if (file.mimeType.startsWith("application/vnd.google-apps")) {
      throw new GoogleApiError(400, "google_download_unsupported", "Los archivos de Google se exportan, no se descargan.");
    }
    const data = Buffer.from(file.content);
    if (data.length > maxBytes) throw new GoogleApiError(400, "google_file_too_large", "El archivo es demasiado grande para indexarlo.");
    return data;
  }

  async convertToDoc(token: string, fileId: string): Promise<string> {
    const email = this.auth(token, featureScopes.drive_write).email;
    const file = this.visible(token, fileId);
    const copy: FakeFile = {
      id: this.nextId("tmp_"), name: `${file.name} (texto)`, mimeType: GOOGLE_MIME.doc, parents: [], driveId: null,
      owner: email, readers: new Set(), writers: new Set(), content: file.content, version: 1,
      modifiedTime: new Date().toISOString(), trashed: false, appProperties: {}
    };
    this.files.set(copy.id, copy);
    return copy.id;
  }

  async deleteFile(token: string, fileId: string): Promise<void> {
    const email = this.auth(token, featureScopes.drive_write).email;
    const file = this.files.get(fileId);
    if (file && file.owner === email) this.files.delete(fileId);
  }

  async slideTexts(token: string, presentationId: string) {
    const file = this.visible(token, presentationId);
    return (file.slides ?? []).map((slide) => ({ ...slide }));
  }

  // --- Drive: cambios ---------------------------------------------------------

  async startPageToken(token: string): Promise<string> {
    this.driveRead(token);
    return String(this.seq);
  }

  async listChanges(token: string, pageToken: string) {
    const email = this.driveRead(token);
    const from = Number(pageToken);
    const latest = new Map<string, GChange>();
    for (const entry of this.changeLog) {
      if (entry.seq < from || !entry.audience.has(email)) continue;
      const file = this.files.get(entry.fileId);
      const accessible = file ? this.canAccess(email, file) : false;
      latest.set(entry.fileId, accessible && file
        ? { fileId: entry.fileId, removed: false, file: this.toGFile(file) }
        : { fileId: entry.fileId, removed: true, file: null });
    }
    return { changes: [...latest.values()], nextPageToken: null, newStartPageToken: String(this.seq) };
  }

  async watchChanges(token: string, _pageToken: string, channel: { id: string; address: string; token: string; expirationMs: number }) {
    const email = this.driveRead(token);
    this.channels.set(channel.id, { email, token: channel.token, address: channel.address });
    return { resourceId: `res-${channel.id.slice(0, 8)}`, expiration: String(Date.now() + channel.expirationMs) };
  }

  async stopChannel(_token: string, channelId: string): Promise<void> {
    this.channels.delete(channelId);
  }

  // --- Drive: escritura -------------------------------------------------------

  async findByAppProperty(token: string, key: string, value: string): Promise<GFile | null> {
    const email = this.auth(token, featureScopes.drive_write).email;
    for (const file of this.files.values()) {
      if (file.appProperties[key] === value && this.canAccess(email, file)) return this.toGFile(file);
    }
    return null;
  }

  private contentFor(mimeType: string, content: Buffer | undefined, contentType: string | undefined): string {
    const text = content?.toString("utf8") ?? "";
    if (mimeType === GOOGLE_MIME.doc && contentType?.includes("html")) return stripHtml(text);
    return text;
  }

  async createFile(token: string, input: { name: string; mimeType: string; parents?: string[]; content?: Buffer; contentType?: string; appProperties?: Record<string, string> }) {
    const email = this.auth(token, featureScopes.drive_write).email;
    for (const parentId of input.parents ?? []) this.visible(token, parentId, true);
    const file: FakeFile = {
      id: this.nextId(input.mimeType === GOOGLE_MIME.doc ? "doc_" : input.mimeType === GOOGLE_MIME.sheet ? "sheet_" : "file_"),
      name: input.name, mimeType: input.mimeType, parents: input.parents ?? [], driveId: null, owner: email,
      readers: new Set(), writers: new Set(), content: this.contentFor(input.mimeType, input.content, input.contentType),
      version: 1, modifiedTime: new Date().toISOString(), trashed: false, appProperties: { ...(input.appProperties ?? {}) }
    };
    this.mutate(file, () => this.files.set(file.id, file));
    return this.toGFile(file);
  }

  async updateFileContent(token: string, fileId: string, content: Buffer, contentType: string) {
    this.auth(token, featureScopes.drive_write);
    const file = this.visible(token, fileId, true);
    this.mutate(file, () => {
      file.content = this.contentFor(file.mimeType, content, contentType);
      file.version += 1;
      file.modifiedTime = new Date().toISOString();
    });
    return this.toGFile(file);
  }

  async share(token: string, fileId: string, email: string, role: "reader" | "commenter" | "writer") {
    this.auth(token, featureScopes.drive_write);
    const file = this.visible(token, fileId, true);
    this.users.add(email.toLowerCase());
    this.mutate(file, () => (role === "writer" ? file.writers : file.readers).add(email.toLowerCase()));
  }

  async writeSlides(token: string, input: { presentationId?: string; title: string; slides: Array<{ title: string; body: string }>; parents?: string[]; appProperties?: Record<string, string> }) {
    const email = this.auth(token, featureScopes.drive_write).email;
    const slides = input.slides.map((slide, index) => ({ objectId: `p${index + 1}`, text: `${slide.title}\n${slide.body}`.trim() }));
    if (input.presentationId) {
      const file = this.visible(token, input.presentationId, true);
      this.mutate(file, () => {
        file.slides = slides;
        file.name = input.title;
        file.version += 1;
        file.modifiedTime = new Date().toISOString();
      });
      return this.toGFile(file);
    }
    const file: FakeFile = {
      id: this.nextId("slides_"), name: input.title, mimeType: GOOGLE_MIME.slides, parents: input.parents ?? [], driveId: null,
      owner: email, readers: new Set(), writers: new Set(), content: "", slides, version: 1,
      modifiedTime: new Date().toISOString(), trashed: false, appProperties: { ...(input.appProperties ?? {}) }
    };
    this.mutate(file, () => this.files.set(file.id, file));
    return this.toGFile(file);
  }

  // --- Mutaciones para tests y demos -----------------------------------------

  unshare(fileId: string, email: string) {
    const file = this.files.get(fileId);
    if (!file) return;
    this.mutate(file, () => {
      file.readers.delete(email);
      file.writers.delete(email);
    });
  }

  editContent(fileId: string, content: string) {
    const file = this.files.get(fileId);
    if (!file) return;
    this.mutate(file, () => {
      file.content = content;
      file.version += 1;
      file.modifiedTime = new Date().toISOString();
    });
  }

  trash(fileId: string) {
    const file = this.files.get(fileId);
    if (file) this.mutate(file, () => (file.trashed = true));
  }

  addFile(input: { id?: string; name: string; mimeType: string; parents: string[]; owner: string; content: string; readers?: string[] }) {
    const file: FakeFile = {
      id: input.id ?? this.nextId("file_"), name: input.name, mimeType: input.mimeType, parents: input.parents, driveId: null,
      owner: input.owner, readers: new Set(input.readers ?? []), writers: new Set(), content: input.content, version: 1,
      modifiedTime: new Date().toISOString(), trashed: false, appProperties: {}
    };
    this.users.add(input.owner);
    this.mutate(file, () => this.files.set(file.id, file));
    return file.id;
  }

  // --- Gmail ------------------------------------------------------------------

  async searchThreads(token: string, query: string, max: number) {
    const email = this.auth(token, [...featureScopes.gmail_read, ...featureScopes.gmail_compose]).email;
    const terms = query.toLowerCase().split(/\s+/).filter((term) => term && !term.includes(":"));
    return [...this.threads.values()]
      .filter((thread) => thread.owner === email)
      .filter((thread) => {
        const haystack = `${thread.subject} ${thread.messages.map((m) => `${m.from} ${m.body}`).join(" ")}`.toLowerCase();
        return terms.every((term) => haystack.includes(term));
      })
      .slice(0, max)
      .map((thread) => ({
        id: thread.id, subject: thread.subject, snippet: thread.snippet,
        from: thread.messages[0]?.from ?? "", date: thread.messages.at(-1)?.date ?? "", messageCount: thread.messages.length
      }));
  }

  async getThread(token: string, threadId: string) {
    const email = this.auth(token, [...featureScopes.gmail_read, ...featureScopes.gmail_compose]).email;
    const thread = this.threads.get(threadId);
    if (!thread || thread.owner !== email) return null;
    const { owner: _owner, ...rest } = thread;
    return structuredClone(rest);
  }

  async createDraft(token: string, raw: string, threadId?: string) {
    const email = this.auth(token, featureScopes.gmail_compose).email;
    const draftId = this.nextId("r-");
    this.drafts.set(draftId, { owner: email, raw, threadId });
    return { draftId, messageId: this.nextId("m-") };
  }

  async sendMessage(token: string, raw: string, threadId?: string) {
    const email = this.auth(token, [...featureScopes.gmail_send, ...featureScopes.gmail_compose]).email;
    this.sent.push({ owner: email, raw, threadId });
    return { messageId: this.nextId("m-"), threadId: threadId ?? this.nextId("t-") };
  }

  async sendDraft(token: string, draftId: string) {
    const email = this.auth(token, featureScopes.gmail_compose).email;
    const draft = this.drafts.get(draftId);
    if (!draft || draft.owner !== email) throw googleNotFound();
    this.drafts.delete(draftId);
    this.sent.push(draft);
    return { messageId: this.nextId("m-"), threadId: draft.threadId ?? this.nextId("t-") };
  }

  // --- Calendar ---------------------------------------------------------------

  async listEvents(token: string, options: { timeMin: string; timeMax: string; query?: string; max: number }) {
    const email = this.auth(token, [...featureScopes.calendar_read, ...featureScopes.calendar_write]).email;
    const query = options.query?.toLowerCase();
    return [...this.events.values()]
      .filter((event) => event.owner === email || event.attendees.some((a) => a.email === email))
      .filter((event) => event.end > options.timeMin && event.start < options.timeMax)
      .filter((event) => !query || event.summary.toLowerCase().includes(query))
      .sort((a, b) => a.start.localeCompare(b.start))
      .slice(0, options.max)
      .map(({ owner: _owner, ...event }) => structuredClone(event));
  }

  async freeBusy(token: string, emails: string[], timeMin: string, timeMax: string) {
    this.auth(token, [...featureScopes.calendar_read, ...featureScopes.calendar_write]);
    const result: Record<string, Array<{ start: string; end: string }> | null> = {};
    for (const raw of emails) {
      const email = raw.toLowerCase();
      if (!this.users.has(email)) {
        result[email] = null;
        continue;
      }
      result[email] = [...this.events.values()]
        .filter((event) => (event.owner === email || event.attendees.some((a) => a.email === email)) && event.end > timeMin && event.start < timeMax)
        .map((event) => ({ start: event.start, end: event.end }));
    }
    return result;
  }

  async insertEvent(token: string, input: { id: string; summary: string; description: string; start: string; end: string; attendees: string[]; withMeet: boolean }) {
    const email = this.auth(token, featureScopes.calendar_write).email;
    const existing = this.events.get(input.id);
    if (existing) {
      const { owner: _owner, ...event } = existing;
      return structuredClone(event);
    }
    const code = input.withMeet ? `${this.letters(3)}-${this.letters(4)}-${this.letters(3)}` : null;
    const event: FakeEvent = {
      id: input.id, owner: email, summary: input.summary, description: input.description, start: input.start, end: input.end,
      attendees: input.attendees.map((attendee) => ({ email: attendee.toLowerCase(), responseStatus: "needsAction" })),
      meetUrl: code ? `https://meet.google.com/${code}` : null, meetingCode: code,
      htmlLink: `https://calendar.google.com/calendar/event?eid=${input.id}`
    };
    this.events.set(event.id, event);
    const { owner: _owner, ...dto } = event;
    return structuredClone(dto);
  }

  private letters(n: number) {
    return Array.from(randomBytes(n), (byte) => String.fromCharCode(97 + (byte % 26))).join("");
  }

  // --- Meet -------------------------------------------------------------------

  private conferenceFor(token: string, recordName: string) {
    const email = this.auth(token, featureScopes.meet_read).email;
    const record = [...this.conferences.values()].find((item) => item.name === recordName);
    if (!record || !record.attendees.includes(email)) throw googleNotFound();
    return record;
  }

  async conferenceRecords(token: string, meetingCode: string) {
    const email = this.auth(token, featureScopes.meet_read).email;
    const record = this.conferences.get(meetingCode);
    if (!record || !record.attendees.includes(email)) return [];
    return [{ name: record.name, startTime: record.startTime, endTime: record.endTime, meetingCode }];
  }

  async participants(token: string, recordName: string) {
    const record = this.conferenceFor(token, recordName);
    const names = [...new Set(record.entries.map((entry) => entry.participant))];
    return names.map((displayName, index) => ({ name: `${recordName}/participants/${index + 1}`, displayName, earliestStartTime: record.startTime }));
  }

  async transcriptEntries(token: string, recordName: string) {
    const record = this.conferenceFor(token, recordName);
    return { transcript: `${recordName}/transcripts/t1`, docsFileId: null, entries: record.entries.map((entry) => ({ ...entry })) };
  }

  async recordings(token: string, recordName: string) {
    this.conferenceFor(token, recordName);
    return [{ name: `${recordName}/recordings/r1`, driveFileId: "rec_mock_1", exportUri: "https://drive.google.com/file/d/rec_mock_1/view" }];
  }

  /** Para demos: simula que una reunión creada desde la sala ya ocurrió y tiene transcripción. */
  addConference(meetingCode: string, attendees: string[], entries: GTranscriptEntry[]) {
    const startTime = entries[0]?.startTime ?? new Date().toISOString();
    this.conferences.set(meetingCode, {
      name: `conferenceRecords/${meetingCode.replace(/-/g, "")}`,
      meetingCode, startTime, endTime: entries.at(-1)?.startTime ?? startTime, attendees: attendees.map((a) => a.toLowerCase()), entries
    });
  }

  // --- People -----------------------------------------------------------------

  async searchPeople(token: string, query: string, max: number) {
    const email = this.auth(token, featureScopes.contacts_read).email;
    const q = query.toLowerCase();
    const pool = [...(this.contacts.get(email) ?? []), ...(email.endsWith(`@${DOMAIN}`) ? this.directory : [])];
    return pool.filter((person) => `${person.name} ${person.email}`.toLowerCase().includes(q)).slice(0, max);
  }

  // --- Datos de ejemplo -------------------------------------------------------

  private loadFixtures() {
    const seba = `seba@${DOMAIN}`;
    const julia = `julia@${DOMAIN}`;
    const vale = `vale@${DOMAIN}`;
    const ana = "ana@tallersur.test";
    for (const email of [seba, julia, vale, ana]) this.users.add(email);
    const now = new Date().toISOString();
    const put = (file: Omit<FakeFile, "readers" | "writers" | "version" | "modifiedTime" | "trashed" | "appProperties" | "driveId"> & { readers?: string[]; driveId?: string }) => {
      this.files.set(file.id, {
        ...file, driveId: file.driveId ?? null, readers: new Set(file.readers ?? []), writers: new Set(),
        version: 1, modifiedTime: now, trashed: false, appProperties: {}
      });
    };

    put({ id: "fld_producto", name: "Producto · Investigación", mimeType: GOOGLE_MIME.folder, parents: [], owner: seba, content: "", readers: [julia] });
    put({
      id: "doc_entrevistas", name: "Entrevistas con clientes", mimeType: GOOGLE_MIME.doc, parents: ["fld_producto"], owner: seba,
      content: [
        "# Hallazgos de entrevistas",
        "Hablamos con doce equipos que usan la herramienta todos los días.",
        "## Onboarding",
        "El alta tarda demasiado: la mitad de los equipos abandona antes de invitar a su primer compañero. Proponen un recorrido guiado de tres pasos.",
        "## Precios",
        "Los equipos chicos piden un plan mensual sin permanencia y factura en euros."
      ].join("\n\n")
    });
    put({
      id: "sheet_metricas", name: "Métricas de activación", mimeType: GOOGLE_MIME.sheet, parents: ["fld_producto"], owner: seba,
      content: "Semana,Altas,Activados,Tasa\n2026-W44,120,54,45%\n2026-W45,131,61,47%\n2026-W46,118,49,42%"
    });
    put({
      id: "slides_propuesta", name: "Propuesta de valor", mimeType: GOOGLE_MIME.slides, parents: ["fld_producto"], owner: seba, content: "",
    });
    this.files.get("slides_propuesta")!.slides = [
      { objectId: "p1", text: "Propuesta de valor\nUn lugar para que el equipo y sus agentes trabajen juntos." },
      { objectId: "p2", text: "Problema\nLa información queda repartida entre mails, documentos y chats." },
      { objectId: "p3", text: "Solución\nSalas con conversación, mesa de trabajo y memoria compartida." }
    ];
    put({
      id: "pdf_contrato", name: "Contrato marco.pdf", mimeType: "application/pdf", parents: ["fld_producto"], owner: seba,
      content: "Contrato marco de servicios.\nVigencia de doce meses.\fCláusula de confidencialidad: la información del cliente no se comparte con terceros.\fRescisión con treinta días de preaviso."
    });
    put({ id: "txt_notas", name: "notas.txt", mimeType: "text/plain", parents: ["fld_producto"], owner: seba, content: "Recordatorio: revisar la propuesta de onboarding con Julia el jueves." });
    put({ id: "fld_archivo", name: "Archivo", mimeType: GOOGLE_MIME.folder, parents: ["fld_producto"], owner: seba, content: "" });
    put({ id: "doc_viejo", name: "Notas viejas", mimeType: GOOGLE_MIME.doc, parents: ["fld_archivo"], owner: seba, content: "# Ideas descartadas\n\nUn plan anual con descuento por volumen." });

    put({ id: "fld_finanzas", name: "Finanzas 2026", mimeType: GOOGLE_MIME.folder, parents: [], owner: seba, content: "" });
    put({ id: "sheet_presupuesto", name: "Presupuesto 2026", mimeType: GOOGLE_MIME.sheet, parents: ["fld_finanzas"], owner: seba, content: "Partida,Importe\nSueldos,48000\nHerramientas,3200" });

    this.drives.set("sd_estudio", { id: "sd_estudio", name: "Estudio Norte", members: new Set([seba, julia]) });
    put({ id: "doc_manual", name: "Manual de marca", mimeType: GOOGLE_MIME.doc, parents: ["sd_estudio"], driveId: "sd_estudio", owner: seba, content: "# Voz\n\nHablamos con claridad y cercanía.\n\n# Color\n\nAzul cobalto como color principal." });

    put({ id: "fld_taller", name: "Taller", mimeType: GOOGLE_MIME.folder, parents: [], owner: ana, content: "" });
    put({ id: "doc_taller", name: "Procedimientos del taller", mimeType: GOOGLE_MIME.doc, parents: ["fld_taller"], owner: ana, content: "# Turnos\n\nEl alta de turnos se hace los lunes." });

    const thread = (id: string, owner: string, subject: string, messages: Array<{ from: string; to: string; body: string; offset: number }>) => {
      this.threads.set(id, {
        id, owner, subject, snippet: messages[0]!.body.slice(0, 120),
        messages: messages.map((m, index) => ({
          id: `${id}-m${index + 1}`, threadId: id, from: m.from, to: [m.to], cc: [], subject, date: day(m.offset, 10),
          snippet: m.body.slice(0, 120), body: m.body
        }))
      });
    };
    thread("thr_forma", seba, "Propuesta para Forma", [
      { from: "Marta Ruiz <marta.ruiz@acme.test>", to: seba, offset: -2, body: "Hola Seba, ¿nos mandan la propuesta de lanzamiento de Forma? Mi teléfono es +34 612 345 678 por cualquier duda." },
      { from: `Seba <${seba}>`, to: "marta.ruiz@acme.test", offset: -1, body: "Hola Marta, esta semana te la enviamos con el cartel y el plan de medios." }
    ]);
    thread("thr_factura", seba, "Factura de noviembre", [
      { from: "Administración <admin@proveedor.test>", to: seba, offset: -3, body: "Adjuntamos la factura de noviembre. IBAN ES91 2100 0418 4502 0005 1332." }
    ]);

    const event = (id: string, owner: string, summary: string, start: string, end: string, attendees: string[]) => {
      this.events.set(id, { id, owner, summary, start, end, attendees: attendees.map((email) => ({ email, responseStatus: "accepted" })), meetUrl: null, meetingCode: null, htmlLink: null });
    };
    event("evt_planning", seba, "Planificación semanal", day(1, 9), day(1, 10), [julia]);
    event("evt_cliente", julia, "Llamada con cliente", day(1, 14), day(1, 15), []);
    event("evt_foco", seba, "Bloque de foco", day(2, 9), day(2, 12), []);

    this.addConference("abc-defg-hij", [seba, julia], [
      { participant: "Seba", text: "Arrancamos con el onboarding. Decidimos lanzar el recorrido guiado de tres pasos en diciembre.", startTime: day(-1, 15, 0) },
      { participant: "Julia", text: "Me encargo de prototipar el recorrido para el viernes 4 de diciembre.", startTime: day(-1, 15, 4) },
      { participant: "Seba", text: "Acordamos que el plan mensual sin permanencia entra en la próxima versión.", startTime: day(-1, 15, 9) },
      { participant: "Julia", text: "¿Quién valida los precios con finanzas?", startTime: day(-1, 15, 12) },
      { participant: "Seba", text: "Voy a preparar la propuesta para Marta antes del lunes.", startTime: day(-1, 15, 15) }
    ]);

    this.contacts.set(seba, [
      { name: "Marta Ruiz", email: "marta.ruiz@acme.test", source: "contact", title: "Directora de marketing en Acme" }
    ]);
    this.directory.push(
      { name: "Seba", email: seba, source: "directory", title: "Coordinación" },
      { name: "Julia", email: julia, source: "directory", title: "Diseño de producto" },
      { name: "Vale", email: vale, source: "directory", title: "Producción" }
    );
  }
}
