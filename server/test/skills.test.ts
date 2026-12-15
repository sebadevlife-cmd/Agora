import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defaultConfig } from "../src/modules/agents/config.ts";
import { buildContext } from "../src/modules/agents/context.ts";
import { composeSystemPrompt } from "../src/modules/agents/runtime.ts";
import {
  activeRoomSkills, allSkillKeys, defaultSkillsForRoom, ensureRoomSkills,
  ROOM_SKILLS, setRoomSkills, SKILLS_BY_PACK
} from "../src/modules/skills/assignments.ts";
import { buildSkillIndex } from "../src/modules/skills/context.ts";
import {
  getSkill, loadSkillCatalog, MAX_INDEX_CHARS, MAX_SKILL_BODY_CHARS,
  parseSkillFile, resolveSkillFile, truncateSkillBody
} from "../src/modules/skills/loader.ts";
import { departmentSeed } from "../src/packs/_shared/department.ts";
import { getTool } from "../src/modules/tools/registry.ts";
import { createTestContext, type TestContext } from "./helpers.ts";

let t: TestContext;
let roomId: string;
let agentId: string;

const asSeba = () => t.actor("seba");
const putSkills = (cookie: string, id: string, skills: string[]) =>
  t.app.inject({ method: "PUT", url: `/api/v1/rooms/${id}/skills`, payload: { skills }, headers: { cookie } });

beforeAll(async () => {
  t = await createTestContext();
  await departmentSeed("producto")!(t.db, t.seed);
  roomId = t.seed.rooms.producto!;
  const [agent] = await t.db.query<{ id: string }>(
    "SELECT principal_id AS id FROM room_membership WHERE room_id = $1 AND principal_type = 'agent' LIMIT 1",
    [roomId]
  );
  agentId = agent!.id;
});
afterAll(() => t.close());

describe("catálogo de skills wondelai", () => {
  it("lee 40 skills con frontmatter, descripción y cuerpo", async () => {
    const catalog = await loadSkillCatalog();
    expect(catalog.size).toBe(40);
    for (const key of allSkillKeys()) {
      const entry = catalog.get(key);
      expect(entry, key).toBeTruthy();
      expect(entry!.name, key).toBeTruthy();
      expect(entry!.description.length, key).toBeGreaterThan(20);
      expect(entry!.body.length, key).toBeGreaterThan(200);
    }
  });

  it("parsea descripción multilínea entre comillas y saca el cuerpo", () => {
    const entry = parseSkillFile(
      "---\nname: demo\ndescription: 'Primera línea\n\nsegunda línea.'\nlicense: MIT\nmetadata:\n  version: \"2.0.0\"\n---\n\n# Cuerpo\nTexto",
      "demo"
    );
    expect(entry.name).toBe("demo");
    expect(entry.description).toBe("Primera línea segunda línea.");
    expect(entry.version).toBe("2.0.0");
    expect(entry.body).toBe("# Cuerpo\nTexto");
  });

  it("rechaza claves inválidas y path traversal", () => {
    expect(() => resolveSkillFile("../secret")).toThrow();
    expect(() => resolveSkillFile("clean-code/../../x")).toThrow();
    expect(resolveSkillFile("clean-code")).toMatch(/clean-code[\\/]SKILL\.md$/);
  });

  it("recorta el cuerpo a 12 000 caracteres", async () => {
    const long = truncateSkillBody("x".repeat(20_000));
    expect(long.truncated).toBe(true);
    expect(long.content.length).toBe(MAX_SKILL_BODY_CHARS);
    const entry = await getSkill("jobs-to-be-done");
    const bounded = truncateSkillBody(entry!.body);
    expect(bounded.truncated).toBe(true);
    expect(bounded.content.length).toBeLessThanOrEqual(MAX_SKILL_BODY_CHARS);
  });
});

describe("asignación por pack y sala", () => {
  it("el seed del pack deja sus skills y es idempotente", async () => {
    const active = await activeRoomSkills(t.db, t.seed.orgId, roomId);
    expect(new Set(active)).toEqual(new Set(SKILLS_BY_PACK.producto));
    await ensureRoomSkills(t.db, { orgId: t.seed.orgId, roomId, keys: SKILLS_BY_PACK.producto, by: asSeba().principal });
    const rows = await t.db.query<{ n: number }>("SELECT count(*)::int AS n FROM room_skill WHERE room_id = $1", [roomId]);
    expect(rows[0]!.n).toBe(SKILLS_BY_PACK.producto.length);
  });

  it("no reactiva una skill que una persona desactivó", async () => {
    const disabled = SKILLS_BY_PACK.producto[0]!;
    await t.db.query("UPDATE room_skill SET enabled = false WHERE room_id = $1 AND skill_key = $2", [roomId, disabled]);
    await ensureRoomSkills(t.db, { orgId: t.seed.orgId, roomId, keys: SKILLS_BY_PACK.producto, by: asSeba().principal });
    expect(await activeRoomSkills(t.db, t.seed.orgId, roomId)).not.toContain(disabled);
    const [row] = await t.db.query<{ enabled: boolean }>(
      "SELECT enabled FROM room_skill WHERE room_id = $1 AND skill_key = $2", [roomId, disabled]
    );
    expect(row!.enabled).toBe(false);
  });

  it("todas las skills declaradas por packs y salas están en el catálogo", async () => {
    const catalog = await loadSkillCatalog();
    for (const keys of [...Object.values(SKILLS_BY_PACK), ...Object.values(ROOM_SKILLS)]) {
      expect(keys.length).toBeLessThanOrEqual(8);
      for (const key of keys) expect(catalog.has(key), key).toBe(true);
    }
    expect(defaultSkillsForRoom({ slug: "marca" })).toContain("storybrand-messaging");
    expect(defaultSkillsForRoom({ slug: "web" })).toContain("top-design");
    expect(defaultSkillsForRoom({ slug: "forma" })).toContain("jobs-to-be-done");
    expect(defaultSkillsForRoom({ slug: "operaciones" })).toEqual([]);
  });
});

describe("rutas de skills de la sala", () => {
  it("GET devuelve asignadas y catálogo; PUT requiere owner", async () => {
    await setRoomSkills(t.db, asSeba(), roomId, SKILLS_BY_PACK.producto);
    const seba = await t.login("seba");
    const julia = await t.login("julia");
    const get = await t.app.inject({ method: "GET", url: `/api/v1/rooms/${roomId}/skills`, headers: { cookie: seba } });
    expect(get.statusCode).toBe(200);
    const body = get.json();
    expect(body.catalog).toHaveLength(40);
    expect(body.skills.some((item: any) => item.key === "continuous-discovery" && item.enabled)).toBe(true);

    const outsider = await t.app.inject({ method: "GET", url: `/api/v1/rooms/${roomId}/skills`, headers: { cookie: await t.login("ana") } });
    expect(outsider.statusCode).toBe(404);

    expect((await putSkills(julia, roomId, ["clean-code"])).statusCode).toBe(403);
    const saved = await putSkills(seba, roomId, ["clean-code", "jobs-to-be-done"]);
    expect(saved.statusCode).toBe(200);
    expect(new Set(await activeRoomSkills(t.db, t.seed.orgId, roomId))).toEqual(new Set(["clean-code", "jobs-to-be-done"]));
    const savedBody = saved.json();
    expect(savedBody.skills.find((item: any) => item.key === "clean-code")).toMatchObject({ enabled: true, source: "sala" });
    expect(savedBody.skills.find((item: any) => item.key === "continuous-discovery")).toMatchObject({ enabled: false, source: "pack" });
  });

  it("rechaza skills desconocidas y más de 8", async () => {
    const seba = await t.login("seba");
    expect((await putSkills(seba, roomId, ["no-existe"])).statusCode).toBe(400);
    expect((await putSkills(seba, roomId, [...(await loadSkillCatalog()).keys()].slice(0, 9))).statusCode).toBe(400);
  });
});

describe("inyección en el prompt y tool skills.read", () => {
  it("inyecta solo el índice; el cuerpo aparece si se menciona la skill", async () => {
    await setRoomSkills(t.db, asSeba(), roomId, ["jobs-to-be-done", "clean-code"]);
    const [room] = await t.db.query<any>("SELECT * FROM room WHERE id = $1", [roomId]);
    const config = defaultConfig({ id: agentId, org_id: t.seed.orgId, slug: "x", name: "X", role: "Producto", department: "Producto" }, "modelo");
    const toolIds = [...config.toolIds];
    const agent = { id: agentId, name: "X", role: "Producto", slug: "x" };
    const base = {
      db: t.db, actor: asSeba(), room, role: "owner" as const, agent, config, sourceMessage: null
    };

    const sections = await buildContext({ ...base, instruction: "Revisá el roadmap del trimestre." });
    const skillsSection = sections.find((section) => section.key === "skills");
    expect(skillsSection).toBeTruthy();
    expect(skillsSection!.title).toBe("Skills de la sala");
    expect(skillsSection!.content).toContain("jobs-to-be-done");
    expect(skillsSection!.content).toContain("clean-code");
    expect(skillsSection!.content).not.toContain("Jobs to Be Done Framework");
    expect(skillsSection!.content.length).toBeLessThanOrEqual(MAX_INDEX_CHARS);
    expect(sections.some((section) => section.key === "skill-body")).toBe(false);

    const prompt = composeSystemPrompt(config, sections);
    expect(prompt).toContain("## Skills de la sala");
    expect(prompt).toContain("no habilitan herramientas");
    expect(config.toolIds).toEqual(toolIds);

    const mentioned = await buildContext({ ...base, instruction: "Usá la skill jobs-to-be-done para este pedido." });
    const body = mentioned.find((section) => section.key === "skill-body");
    expect(body).toBeTruthy();
    expect(body!.title).toBe("Skill cargada: jobs-to-be-done");
    expect(body!.content).toContain("Jobs to Be Done Framework");
    expect(body!.content.length).toBeLessThanOrEqual(MAX_SKILL_BODY_CHARS + 120);
  });

  it("limita el índice a 2 000 caracteres", async () => {
    const catalog = await loadSkillCatalog();
    const entries = [...catalog.values()].slice(0, 8);
    const index = buildSkillIndex(entries);
    expect(index.length).toBeLessThanOrEqual(MAX_INDEX_CHARS);
    for (const entry of entries) expect(index).toContain(entry.key);
  });

  it("skills.read devuelve solo skills asignadas y recorta el cuerpo", async () => {
    await setRoomSkills(t.db, asSeba(), roomId, ["jobs-to-be-done"]);
    const tool = getTool("skills.read")!;
    const ctx = {
      db: t.db, actor: asSeba(), roomId, role: "owner", job: null, idempotencyKey: "k",
      config: {}, agentConfig: null, env: {} as any, secret: async () => ""
    } as any;
    const result = await tool.handler({ skill: "jobs-to-be-done" }, ctx) as any;
    expect(result.data.skill).toBe("jobs-to-be-done");
    expect(result.data.truncated).toBe(true);
    expect(String(result.data.content).length).toBeLessThanOrEqual(MAX_SKILL_BODY_CHARS);
    await expect(tool.handler({ skill: "clean-code" }, ctx)).rejects.toThrow(/No encontramos/);
  });
});
