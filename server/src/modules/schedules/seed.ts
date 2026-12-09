import type { Db } from "../../lib/db.ts";
import type { Actor } from "../../lib/principal.ts";
import type { DemoSeed } from "../packs/seed.ts";
import { listWorkflowTemplates } from "../workflows/registry.ts";
import { createScheduleTx } from "./service.ts";

interface LegacyRoutine {
  seedKey: string;
  name: string;
  description: string;
  cron: string;
  /** Claves de workflow candidatas (en orden) y palabras para reconocerlo por nombre. */
  workflowKeys: string[];
  nameHints: string[];
  /** Salas candidatas por slug, en orden de preferencia. */
  rooms: string[];
}

/** Equivalentes de los crons del sistema anterior. Apuntan a workflows de los packs si existen. */
export const legacyRoutines: LegacyRoutine[] = [
  {
    seedKey: "legacy:daily-coordination", name: "Coordinación diaria", description: "Repaso de prioridades y bloqueos del día.",
    cron: "0 8 * * 1-5", workflowKeys: ["daily-coordination", "coordinacion-diaria"], nameHints: ["coordinacion diaria", "daily coordination"],
    rooms: ["direccion", "coordinacion", "operaciones", "producto"]
  },
  {
    seedKey: "legacy:disk-monitor", name: "Monitor de disco", description: "Revisa el espacio en disco de los servidores.",
    cron: "0 9 * * *", workflowKeys: ["disk-monitor", "monitor-disco", "monitor-de-disco"], nameHints: ["disco", "disk"],
    rooms: ["tecnologia", "ai-factory", "infraestructura"]
  },
  {
    seedKey: "legacy:resumen-diario", name: "Resumen diario", description: "Resumen de lo que pasó ayer y lo que viene hoy.",
    cron: "30 7 * * 1-5", workflowKeys: ["resumen-diario", "daily-summary", "daily-digest"], nameHints: ["resumen diario", "daily summary"],
    rooms: ["direccion", "coordinacion", "marketing"]
  },
  {
    seedKey: "legacy:calidad-leads", name: "Calidad de leads diaria", description: "Puntúa y depura los leads nuevos.",
    cron: "0 8 * * *", workflowKeys: ["calidad-leads", "calidad-leads-diaria", "lead-quality", "leads-quality-daily"], nameHints: ["calidad de leads", "calidad leads", "lead quality"],
    rooms: ["ventas", "comercial", "marketing"]
  },
  {
    seedKey: "legacy:rutina-email", name: "Rutina de email", description: "Clasifica la bandeja y prepara respuestas.",
    cron: "0 9 * * 1-5", workflowKeys: ["rutina-email", "email-routine", "email-triage", "triage-email"], nameHints: ["rutina email", "rutina de email", "bandeja", "email triage"],
    rooms: ["operaciones", "direccion", "marketing"]
  },
  {
    seedKey: "legacy:cierre-jornada", name: "Cierre de jornada + informe", description: "Cierra el día y publica el informe.",
    cron: "5 20 * * 1-5", workflowKeys: ["cierre-jornada", "cierre-jornada-informe", "end-of-day-report"], nameHints: ["cierre de jornada", "cierre jornada", "end of day"],
    rooms: ["direccion", "coordinacion", "operaciones", "producto"]
  }
];

const fold = (text: string) => text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

export function resolveWorkflowKey(routine: LegacyRoutine, available: Array<{ key: string; name: string }>): string | null {
  const keys = new Set(available.map((item) => item.key));
  const byKey = routine.workflowKeys.find((key) => keys.has(key));
  if (byKey) return byKey;
  const byName = available.find((item) => routine.nameHints.some((hint) => fold(item.name).includes(hint) || fold(item.key).includes(hint.replace(/ /g, "-"))));
  return byName?.key ?? null;
}

export interface SeedLog {
  info(message: string): void;
}

/** Siembra las rutinas heredadas; las que no tienen workflow registrado se saltean con aviso. */
export async function seedLegacyRoutines(db: Db, seed: DemoSeed, log: SeedLog = { info: (m) => console.log(m) }) {
  const seba: Actor = { orgId: seed.orgId, principal: { type: "human", id: seed.users.seba! } };
  const orgDefinitions = await db.query<{ workflow_key: string; name: string }>(
    "SELECT DISTINCT workflow_key, definition->>'name' AS name FROM workflow_definition WHERE org_id = $1 AND active",
    [seed.orgId]
  );
  const available = [
    ...listWorkflowTemplates().map((t) => ({ key: t.key, name: t.name })),
    ...orgDefinitions.map((row) => ({ key: row.workflow_key, name: row.name ?? row.workflow_key }))
  ];
  const rooms = await db.query<{ id: string; slug: string }>("SELECT id, slug FROM room WHERE org_id = $1 AND archived_at IS NULL", [seed.orgId]);
  const created: string[] = [];
  for (const routine of legacyRoutines) {
    const workflowKey = resolveWorkflowKey(routine, available);
    if (!workflowKey) {
      log.info(`Rutina «${routine.name}» omitida: no hay un workflow registrado (${routine.workflowKeys.join(", ")}).`);
      continue;
    }
    const room = routine.rooms.map((slug) => rooms.find((r) => r.slug === slug)).find(Boolean)
      ?? rooms.find((r) => r.id === seed.rooms.producto) ?? rooms[0];
    if (!room) continue;
    try {
      const dto = await db.tx((q) => createScheduleTx(q, seba, room.id, {
        name: routine.name, description: routine.description, cron: routine.cron, timezone: "Europe/Madrid",
        target: { type: "workflow", workflowId: workflowKey, inputs: {} }, seedKey: routine.seedKey, enabled: true, catchUp: "skip", overlap: "skip"
      }));
      if (dto) created.push(routine.seedKey);
    } catch (error) {
      log.info(`Rutina «${routine.name}» omitida: ${(error as Error).message}`);
    }
  }
  return created;
}
