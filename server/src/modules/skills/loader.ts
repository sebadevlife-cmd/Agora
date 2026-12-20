import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { serverRoot } from "../../lib/config.ts";

export const SKILLS_DIR = resolve(serverRoot, "skills/wondelai");
export const MAX_SKILLS_PER_ROOM = 8;
export const MAX_SKILL_BODY_CHARS = 12_000;
export const MAX_INDEX_DESC_CHARS = 160;
export const MAX_INDEX_CHARS = 2_000;

const SKILL_KEY = /^[a-z0-9][a-z0-9-]{1,62}$/;
const TRUNCATION_NOTE = "\n\n[Recorte: el procedimiento completo es más largo.]";

export interface SkillEntry {
  key: string;
  name: string;
  description: string;
  version: string;
  body: string;
}

export interface SkillSummary {
  key: string;
  name: string;
  description: string;
  version: string;
}

interface Manifest {
  source?: string;
  commit?: string;
  skills?: Array<{ key: string; version?: string }>;
}

function unquote(value: string): string {
  let text = value.trim();
  if ((text.startsWith("'") && text.endsWith("'")) || (text.startsWith("\"") && text.endsWith("\""))) {
    text = text.slice(1, -1);
  }
  return text.replace(/''/g, "'").replace(/\s+/g, " ").trim();
}

/** Separa el frontmatter simple de un SKILL.md (name, description y versión). */
export function parseFrontmatter(text: string): { meta: Record<string, string>; body: string } {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!match) return { meta: {}, body: text.trim() };
  const raw = match[1] ?? "";
  const meta: Record<string, string> = {};
  let current = "";
  let quote: "'" | "\"" | null = null;
  for (const line of raw.split(/\r?\n/)) {
    if (quote) {
      meta[current] = `${meta[current] ?? ""} ${line.trim()}`.trim();
      if (line.trimEnd().endsWith(quote)) quote = null;
      continue;
    }
    const key = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (key) {
      current = key[1]!;
      const value = key[2]!.trim();
      meta[current] = value;
      if (value.startsWith("'") && !(value.length > 1 && value.endsWith("'"))) quote = "'";
      else if (value.startsWith("\"") && !(value.length > 1 && value.endsWith("\""))) quote = "\"";
      continue;
    }
    if (current && /^\s+\S/.test(line)) {
      meta[current] = `${meta[current] ?? ""} ${line.trim()}`.trim();
    }
  }
  for (const field of ["name", "description", "license"]) {
    if (meta[field] !== undefined) meta[field] = unquote(meta[field]!);
  }
  const version = raw.match(/^\s+version:\s*["']?([^"'\n]+?)["']?\s*$/m)?.[1]?.trim() ?? "";
  if (version) meta.version = version;
  return { meta, body: text.slice(match[0].length).trim() };
}

export function parseSkillFile(text: string, fallbackKey = ""): SkillEntry {
  const { meta, body } = parseFrontmatter(text);
  const name = meta.name || fallbackKey;
  return {
    key: fallbackKey || name,
    name,
    description: meta.description ?? "",
    version: meta.version ?? "",
    body
  };
}

/** Ruta de SKILL.md para una clave válida; rechaza claves inválidas y path traversal. */
export function resolveSkillFile(key: string): string {
  if (!SKILL_KEY.test(key)) throw new Error(`Clave de skill inválida: ${key}`);
  return resolve(SKILLS_DIR, key, "SKILL.md");
}

export function truncateSkillBody(body: string): { content: string; truncated: boolean } {
  const clean = body.trim();
  if (clean.length <= MAX_SKILL_BODY_CHARS) return { content: clean, truncated: false };
  const head = clean.slice(0, MAX_SKILL_BODY_CHARS - TRUNCATION_NOTE.length).trimEnd();
  return { content: `${head}${TRUNCATION_NOTE}`, truncated: true };
}

async function readManifest(): Promise<Manifest> {
  try {
    return JSON.parse(await readFile(resolve(SKILLS_DIR, "manifest.json"), "utf8")) as Manifest;
  } catch {
    return {};
  }
}

let catalogPromise: Promise<Map<string, SkillEntry>> | null = null;

async function readCatalog(): Promise<Map<string, SkillEntry>> {
  const manifest = await readManifest();
  let keys = (manifest.skills ?? []).map((item) => item.key);
  if (!keys.length) {
    const entries = await readdir(SKILLS_DIR, { withFileTypes: true }).catch(() => []);
    keys = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  }
  const catalog = new Map<string, SkillEntry>();
  for (const key of keys) {
    if (!SKILL_KEY.test(key)) throw new Error(`Clave de skill inválida en el manifiesto: ${key}`);
    const text = await readFile(resolveSkillFile(key), "utf8");
    const entry = parseSkillFile(text, key);
    if (!entry.description) throw new Error(`La skill ${key} no tiene description en su frontmatter.`);
    catalog.set(key, entry);
  }
  return catalog;
}

/** Catálogo de skills vendorizadas, cacheado en memoria. */
export async function loadSkillCatalog(): Promise<Map<string, SkillEntry>> {
  catalogPromise ??= readCatalog();
  return catalogPromise;
}

export function resetSkillCatalogCache(): void {
  catalogPromise = null;
}

export async function getSkill(key: string): Promise<SkillEntry | undefined> {
  if (!SKILL_KEY.test(key)) return undefined;
  return (await loadSkillCatalog()).get(key);
}

export async function loadSkillSummaries(): Promise<SkillSummary[]> {
  return [...(await loadSkillCatalog()).values()].map(({ key, name, description, version }) => ({
    key, name, description, version
  }));
}
