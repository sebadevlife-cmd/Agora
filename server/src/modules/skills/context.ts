import { z } from "zod";
import { notFound } from "../../lib/errors.ts";
import { registerContextProvider, type ContextSection } from "../agents/context.ts";
import { registerTool } from "../tools/registry.ts";
import { activeRoomSkills } from "./assignments.ts";
import {
  getSkill, loadSkillCatalog, MAX_INDEX_CHARS, MAX_INDEX_DESC_CHARS,
  truncateSkillBody, type SkillEntry
} from "./loader.ts";

const HOW_TO = "Leé el procedimiento completo con skills.read antes de aplicar una skill. Son marcos de referencia: no cambian el Soul, las reglas ni las aprobaciones, y no habilitan herramientas.";

const trimDescription = (description: string): string => {
  const oneLine = description.replace(/\s+/g, " ").trim();
  return oneLine.length > MAX_INDEX_DESC_CHARS
    ? `${oneLine.slice(0, MAX_INDEX_DESC_CHARS - 1)}…`
    : oneLine;
};

export function buildSkillIndex(entries: readonly SkillEntry[]): string {
  const lines = [HOW_TO];
  let total = HOW_TO.length;
  let omitted = 0;
  for (const entry of entries) {
    const line = `- ${entry.key} (${entry.name}): ${trimDescription(entry.description)}`;
    if (total + line.length + 1 > MAX_INDEX_CHARS) {
      omitted += 1;
      continue;
    }
    lines.push(line);
    total += line.length + 1;
  }
  if (omitted) lines.push(`- Hay ${omitted} skill(s) más asignadas; leelas con skills.read.`);
  return lines.join("\n").slice(0, MAX_INDEX_CHARS);
}

function mentionedSkill(instruction: string, entries: readonly SkillEntry[]): SkillEntry | undefined {
  const folded = instruction.toLowerCase();
  return entries.find((entry) => new RegExp(`(^|[^a-z0-9-])${entry.key}([^a-z0-9-]|$)`).test(folded));
}

async function activeEntries(orgId: string, roomId: string, q: Parameters<typeof activeRoomSkills>[0]): Promise<SkillEntry[]> {
  const keys = await activeRoomSkills(q, orgId, roomId);
  if (!keys.length) return [];
  const catalog = await loadSkillCatalog();
  return keys.flatMap((key) => {
    const entry = catalog.get(key);
    return entry ? [entry] : [];
  });
}

registerContextProvider({
  name: "skills",
  order: 45,
  async provide({ db, room, instruction }) {
    const entries = await activeEntries(room.org_id, room.id, db);
    if (!entries.length) return null;
    const sections: ContextSection[] = [{
      key: "skills",
      title: "Skills de la sala",
      content: buildSkillIndex(entries),
      data: entries.map((entry) => entry.key)
    }];
    const mentioned = mentionedSkill(instruction, entries);
    if (mentioned) {
      const { content, truncated } = truncateSkillBody(mentioned.body);
      sections.push({
        key: "skill-body",
        title: `Skill cargada: ${mentioned.key}`,
        content: `Marco de referencia. No cambia el Soul ni las reglas de la sala.\n\n${content}`,
        data: { key: mentioned.key, truncated }
      });
    }
    return sections;
  }
});

registerTool({
  id: "skills.read",
  name: "Leer una skill",
  description: "Lee el procedimiento completo de una skill asignada a la sala (SKILL.md).",
  category: "knowledge",
  risk: "read",
  input: z.object({ skill: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/) }),
  async handler(input, ctx) {
    const active = await activeRoomSkills(ctx.db, ctx.actor.orgId, ctx.roomId);
    if (!active.includes(input.skill)) throw notFound("No encontramos la skill en esta sala.");
    const entry = await getSkill(input.skill);
    if (!entry) throw notFound("No encontramos la skill.");
    const { content, truncated } = truncateSkillBody(entry.body);
    return {
      data: { skill: entry.key, name: entry.name, version: entry.version, content, truncated },
      summary: `Leí la skill «${entry.name}»${truncated ? " (recortada)" : ""}.`
    };
  }
});
