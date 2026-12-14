import { AppError } from "../../lib/errors.ts";

/**
 * Superficie de Google que usa Ágora. Hay dos implementaciones: live.ts (fetch a las APIs
 * REST, sin SDK) y mock.ts (Google falso en memoria). Todo recibe el access token ya
 * resuelto; ninguna implementación lo guarda ni lo devuelve en errores.
 */

export const GOOGLE_MIME = {
  folder: "application/vnd.google-apps.folder",
  doc: "application/vnd.google-apps.document",
  sheet: "application/vnd.google-apps.spreadsheet",
  slides: "application/vnd.google-apps.presentation",
  shortcut: "application/vnd.google-apps.shortcut"
} as const;

export interface TokenSet {
  accessToken: string;
  refreshToken?: string;
  expiresIn: number;
  scopes: string[];
}

export interface GoogleUserInfo {
  sub: string;
  email: string;
  name: string;
}

export interface ServiceAccountKey {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

export interface GFile {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  driveId?: string | null;
  /** headRevisionId para binarios; version para archivos de Google. */
  revisionId: string;
  modifiedTime: string;
  webViewLink: string;
  size?: number | null;
  trashed?: boolean;
}

export interface GSharedDrive {
  id: string;
  name: string;
}

export interface GChange {
  fileId: string;
  removed: boolean;
  file?: GFile | null;
}

export interface GMailMessage {
  id: string;
  threadId: string;
  from: string;
  to: string[];
  cc: string[];
  subject: string;
  date: string;
  snippet: string;
  body: string;
}

export interface GMailThread {
  id: string;
  subject: string;
  snippet: string;
  messages: GMailMessage[];
}

export interface GCalendarEvent {
  id: string;
  summary: string;
  description?: string;
  start: string;
  end: string;
  attendees: Array<{ email: string; responseStatus?: string }>;
  meetUrl?: string | null;
  meetingCode?: string | null;
  htmlLink?: string | null;
}

export interface GEventInput {
  id: string;
  summary: string;
  description: string;
  start: string;
  end: string;
  timeZone: string;
  attendees: string[];
  withMeet: boolean;
  requestId: string;
}

export interface GConferenceRecord {
  name: string;
  startTime: string;
  endTime: string | null;
  meetingCode: string;
}

export interface GTranscriptEntry {
  participant: string;
  text: string;
  startTime: string;
}

export interface GRecording {
  name: string;
  driveFileId: string | null;
  exportUri: string | null;
}

export interface GPerson {
  name: string;
  email: string;
  source: "contact" | "directory";
  title?: string;
}

export interface GoogleApi {
  readonly mode: "mock" | "live";
  // --- OAuth y tokens -------------------------------------------------------
  authorizeUrl(params: { scopes: string[]; state: string; codeChallenge: string; loginHint?: string; redirectUri: string }): string;
  exchangeCode(params: { code: string; codeVerifier: string; redirectUri: string }): Promise<TokenSet>;
  refresh(refreshToken: string): Promise<TokenSet>;
  serviceAccountToken(key: ServiceAccountKey, subject: string, scopes: string[]): Promise<TokenSet>;
  userInfo(accessToken: string): Promise<GoogleUserInfo>;
  revoke(token: string): Promise<void>;
  // --- Drive ----------------------------------------------------------------
  getFile(token: string, fileId: string): Promise<GFile | null>;
  getSharedDrive(token: string, driveId: string): Promise<GSharedDrive | null>;
  listChildren(token: string, folderId: string, driveId?: string | null): Promise<GFile[]>;
  browse(token: string, options: { parentId?: string; query?: string }): Promise<{ files: GFile[]; drives: GSharedDrive[] }>;
  exportFile(token: string, fileId: string, mime: string): Promise<string>;
  download(token: string, fileId: string, maxBytes: number): Promise<Buffer>;
  /** Copia temporal convertida a Google Docs (PDF/Office -> texto). Devuelve el id de la copia. */
  convertToDoc(token: string, fileId: string): Promise<string>;
  deleteFile(token: string, fileId: string): Promise<void>;
  slideTexts(token: string, presentationId: string): Promise<Array<{ objectId: string; text: string }>>;
  startPageToken(token: string): Promise<string>;
  listChanges(token: string, pageToken: string): Promise<{ changes: GChange[]; nextPageToken: string | null; newStartPageToken: string | null }>;
  watchChanges(token: string, pageToken: string, channel: { id: string; address: string; token: string; expirationMs: number }): Promise<{ resourceId: string; expiration: string }>;
  stopChannel(token: string, channelId: string, resourceId: string): Promise<void>;
  findByAppProperty(token: string, key: string, value: string): Promise<GFile | null>;
  createFile(token: string, input: { name: string; mimeType: string; parents?: string[]; content?: Buffer; contentType?: string; appProperties?: Record<string, string> }): Promise<GFile>;
  updateFileContent(token: string, fileId: string, content: Buffer, contentType: string): Promise<GFile>;
  share(token: string, fileId: string, email: string, role: "reader" | "commenter" | "writer", notify: boolean): Promise<void>;
  /** Presentación con una diapositiva por bloque (Slides API). Si existe, reemplaza el contenido. */
  writeSlides(token: string, input: { presentationId?: string; title: string; slides: Array<{ title: string; body: string }>; parents?: string[]; appProperties?: Record<string, string> }): Promise<GFile>;
  // --- Gmail ----------------------------------------------------------------
  searchThreads(token: string, query: string, max: number): Promise<Array<{ id: string; subject: string; snippet: string; from: string; date: string; messageCount: number }>>;
  getThread(token: string, threadId: string): Promise<GMailThread | null>;
  createDraft(token: string, raw: string, threadId?: string): Promise<{ draftId: string; messageId: string }>;
  sendMessage(token: string, raw: string, threadId?: string): Promise<{ messageId: string; threadId: string }>;
  sendDraft(token: string, draftId: string): Promise<{ messageId: string; threadId: string }>;
  // --- Calendar -------------------------------------------------------------
  listEvents(token: string, options: { timeMin: string; timeMax: string; query?: string; max: number }): Promise<GCalendarEvent[]>;
  freeBusy(token: string, emails: string[], timeMin: string, timeMax: string): Promise<Record<string, Array<{ start: string; end: string }> | null>>;
  insertEvent(token: string, input: GEventInput, sendUpdates: boolean): Promise<GCalendarEvent>;
  // --- Meet -----------------------------------------------------------------
  conferenceRecords(token: string, meetingCode: string): Promise<GConferenceRecord[]>;
  participants(token: string, recordName: string): Promise<Array<{ name: string; displayName: string; earliestStartTime: string }>>;
  transcriptEntries(token: string, recordName: string): Promise<{ transcript: string | null; docsFileId: string | null; entries: GTranscriptEntry[] }>;
  recordings(token: string, recordName: string): Promise<GRecording[]>;
  // --- People ---------------------------------------------------------------
  searchPeople(token: string, query: string, max: number): Promise<GPerson[]>;
}

/** Error de Google ya saneado: sin URL con parámetros, sin cuerpo crudo, sin tokens. */
export class GoogleApiError extends AppError {
  constructor(readonly status: number, code: string, message: string) {
    super(status === 401 ? 409 : status === 403 ? 403 : status === 404 ? 404 : status === 429 ? 503 : status >= 500 ? 502 : 400,
      code, message);
  }
}

export const googleNotFound = () => new GoogleApiError(404, "google_not_found", "Google no encontró ese elemento o no tenés acceso.");
