import { loadConfig } from "../../lib/config.ts";
import type { Db } from "../../lib/db.ts";
import { newId } from "../../lib/ids.ts";
import type { ModuleContext } from "../../lib/module.ts";
import type { Actor } from "../../lib/principal.ts";
import { saveProfile } from "../../modules/agents/config.ts";
import { Runtime } from "../../modules/jobs/runtime.ts";
import { registerPackSeed, type DemoSeed } from "../../modules/packs/index.ts";
import * as rooms from "../../modules/rooms/service.ts";
import { getSoul, saveSoul } from "../../modules/soul/service.ts";
import { decideStep, startRun } from "../../modules/workflows/service.ts";
import { FACTORY_AGENTS } from "./agents.ts";

const SOUL_MARK = "## Fábrica de software";

const SOUL_ADDITIONS = {
  markdown: `${SOUL_MARK}

La sala trabaja como una fábrica de software con agentes especializados: Tech Lead, Fullstack, Frontend, DevOps, QA, Seguridad, Automatizaciones (n8n) y Soporte IT. Cada entrega sigue el mismo camino: spec, ADR, PR chico con pruebas, revisión, CI en verde, puerta de seguridad y release notes. Fusionar, desplegar, activar automatizaciones y tocar servidores siempre lo aprueba una persona.`,
  principles: [
    "Spec y criterios de aceptación antes de escribir código.",
    "Las decisiones difíciles de revertir quedan en un ADR.",
    "PRs chicos, con prueba y fáciles de revertir.",
    "Nada se fusiona ni se despliega sin CI en verde y aprobación humana."
  ],
  rituals: [
    { name: "Revisión de PRs", cadence: "Diaria", description: "Las personas revisan los cambios que dejaron listos los agentes." },
    { name: "Monitoreo de disco", cadence: "Cada 6 horas", description: "Flujo disk_space_monitor: alerta y limpieza con aprobación." }
  ],
  qualityBar: [
    "Cada criterio de aceptación tiene una prueba automatizada.",
    "Sin hallazgos críticos o altos de seguridad abiertos ni secretos en el código.",
    "Cada despliegue tiene plan de reversión y release notes."
  ],
  decisionRules: [
    "Fusionar, desplegar, activar automatizaciones y ejecutar comandos en servidores requieren aprobación de una persona owner o editor.",
    "Una dependencia nueva necesita un ADR aprobado."
  ]
};

const union = <T>(base: T[], extra: T[], key: (item: T) => string) => {
  const seen = new Set(base.map(key));
  return [...base, ...extra.filter((item) => !seen.has(key(item)))].slice(0, 30);
};

/** Pedido de ejemplo para la ejecución en curso: agrega multiply con su prueba. */
export const DEMO_FEATURE_INPUTS = {
  titulo: "Multiplicar en la calculadora",
  pedido: "El equipo de Finanzas necesita multiplicar importes en la calculadora interna, además de sumarlos.",
  requisitos: "Exportar multiply(a, b) desde src/math.js.\nNo romper sum.",
  criterios: "multiply(3, 4) devuelve 12.\nsum(2, 3) sigue devolviendo 5.",
  cambios: [
    { path: "src/math.js", content: "export function sum(a, b) {\n  return a + b;\n}\n\nexport function multiply(a, b) {\n  return a * b;\n}\n" },
    {
      path: "test/multiply.test.js",
      content: "import test from \"node:test\";\nimport assert from \"node:assert/strict\";\nimport { multiply } from \"../src/math.js\";\n\ntest(\"multiplica dos números\", () => {\n  assert.equal(multiply(3, 4), 12);\n});\n"
    }
  ]
};

async function ensureAgent(db: Db, orgId: string, agent: (typeof FACTORY_AGENTS)[number]): Promise<string> {
  for (const slug of [agent.slug, `${agent.slug}-aifactory`]) {
    const [existing] = await db.query<{ id: string; role: string }>("SELECT id, role FROM agent WHERE org_id = $1 AND slug = $2", [orgId, slug]);
    if (existing?.role === agent.role) return existing.id;
    if (existing) continue;
    const id = newId();
    await db.query(
      `INSERT INTO agent (id, org_id, slug, name, role, department, initials, avatar_color)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [id, orgId, slug, agent.agentName, agent.role, agent.department, agent.initials, agent.color]
    );
    return id;
  }
  throw new Error(`No hay un slug libre para el agente ${agent.key}.`);
}

/** Agentes de la fábrica en la sala de Tecnología, con su plantilla. Devuelve ids por clave de plantilla. */
export async function seedFactoryAgents(db: Db, seed: DemoSeed): Promise<{ roomId: string; agents: Record<string, string> } | null> {
  const sebaId = seed.users.seba;
  if (!sebaId) return null;
  const seba: Actor = { orgId: seed.orgId, principal: { type: "human", id: sebaId } };
  const [room] = await db.query<{ id: string }>("SELECT id FROM room WHERE org_id = $1 AND slug = 'tecnologia'", [seed.orgId]);
  const roomId = room?.id ?? seed.rooms.tecnologia;
  if (!roomId) return null;
  const agents: Record<string, string> = {};
  for (const template of FACTORY_AGENTS) {
    const id = await ensureAgent(db, seed.orgId, template);
    agents[template.key] = id;
    seed.agents[template.slug] = id;
    await saveProfile(db, seed.orgId, id, template.key, {}, seba.principal);
  }
  await rooms.addMembers(db, seba, roomId, Object.values(agents).map((id) => ({ type: "agent" as const, id, role: "agent" as const })));
  return { roomId, agents };
}

/** Suma al Soul de Tecnología la forma de trabajo de la fábrica (sin duplicar ni pisar lo que había). */
export async function enrichTechSoul(db: Db, seed: DemoSeed, roomId: string): Promise<void> {
  const seba: Actor = { orgId: seed.orgId, principal: { type: "human", id: seed.users.seba! } };
  const soul = await getSoul(db, seba, roomId);
  if (soul.markdown.includes(SOUL_MARK)) return;
  const f = soul.fields;
  await saveSoul(db, seba, roomId, {
    baseVersion: soul.version,
    markdown: soul.markdown ? `${soul.markdown}\n\n${SOUL_ADDITIONS.markdown}` : SOUL_ADDITIONS.markdown,
    fields: {
      ...f,
      purpose: f.purpose || "Construir y operar el software del estudio con calidad, seguridad y entregas chicas.",
      principles: union(f.principles, SOUL_ADDITIONS.principles, (item) => item),
      rituals: union(f.rituals, SOUL_ADDITIONS.rituals, (item) => item.name),
      qualityBar: union(f.qualityBar, SOUL_ADDITIONS.qualityBar, (item) => item),
      decisionRules: union(f.decisionRules, SOUL_ADDITIONS.decisionRules, (item) => item)
    },
    note: "Fábrica de software: método, calidad y aprobaciones"
  });
}

/**
 * Deja una entrega en curso: corre el flujo hasta la revisión de código (con la aprobación
 * del diseño dada por Seba). Queda con spec, ADR, cambio de código e informes en la mesa.
 */
export async function seedFeatureRun(db: Db, seed: DemoSeed, roomId: string, runtime?: Runtime) {
  const seba: Actor = { orgId: seed.orgId, principal: { type: "human", id: seed.users.seba! } };
  const rt = runtime ?? new Runtime({ config: loadConfig(), db, dispatcher: null as unknown as ModuleContext["dispatcher"], modules: [] });
  const { run } = await startRun(rt, seba, roomId, "feature_delivery", { inputs: DEMO_FEATURE_INPUTS, idempotencyKey: "seed:aifactory:feature" });
  await rt.queue.drain();
  const design = (await db.query<{ status: string }>("SELECT status FROM workflow_run_step WHERE run_id = $1 AND step_id = 'aprobar_diseno'", [run.id]))[0];
  if (design?.status === "waiting") {
    await decideStep(rt, seba, roomId, { runId: run.id, stepId: "aprobar_diseno", decision: "approved", comment: "Va. Chico y con pruebas." });
    await rt.queue.drain();
  }
  return run.id;
}

export async function seedAiFactory(db: Db, seed: DemoSeed, options: { runtime?: Runtime; run?: boolean } = {}) {
  const placed = await seedFactoryAgents(db, seed);
  if (!placed) return null;
  await enrichTechSoul(db, seed, placed.roomId);
  const runId = options.run === false ? null : await seedFeatureRun(db, seed, placed.roomId, options.runtime);
  return { ...placed, runId };
}

registerPackSeed("ai-factory", async (db, seed) => {
  await seedAiFactory(db, seed);
});
