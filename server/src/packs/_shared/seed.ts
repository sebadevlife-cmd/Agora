import type { Db } from "../../lib/db.ts";
import { newId } from "../../lib/ids.ts";
import type { Actor, Principal } from "../../lib/principal.ts";
import { saveProfile } from "../../modules/agents/config.ts";
import * as artifacts from "../../modules/artifacts/service.ts";
import * as messages from "../../modules/messages/service.ts";
import type { DemoSeed } from "../../modules/packs/index.ts";
import * as rooms from "../../modules/rooms/service.ts";
import { createScheduleTx } from "../../modules/schedules/service.ts";
import { getSoul, saveSoul } from "../../modules/soul/service.ts";
import type { DepartmentSpec } from "./department.ts";
import { writeDataPolicy } from "./policy.ts";
import { defaultSkillsForRoom, ensureRoomSkills } from "../../modules/skills/assignments.ts";

async function ensureAgent(db: Db, orgId: string, spec: DepartmentSpec, agent: DepartmentSpec["agents"][number]): Promise<string> {
  const [existing] = await db.query<{ id: string; role: string }>("SELECT id, role FROM agent WHERE org_id = $1 AND slug = $2", [orgId, agent.seed.slug]);
  if (existing?.role === agent.role) return existing.id;
  const slug = existing ? `${agent.seed.slug}-${spec.pack}` : agent.seed.slug;
  const [again] = await db.query<{ id: string }>("SELECT id FROM agent WHERE org_id = $1 AND slug = $2", [orgId, slug]);
  if (again) return again.id;
  const id = newId();
  await db.query(
    `INSERT INTO agent (id, org_id, slug, name, role, department, initials, avatar_color)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [id, orgId, slug, agent.seed.name, agent.role, spec.department, agent.seed.name.charAt(0), agent.seed.color]
  );
  return id;
}

/**
 * Siembra un departamento sobre la demo: sala (nueva o reutilizada), agentes con su
 * plantilla, Soul (sólo si la sala no tenía uno propio), política de datos y una pieza
 * de ejemplo con su mensaje. Es idempotente por slug.
 */
export async function seedDepartment(db: Db, seed: DemoSeed, spec: DepartmentSpec): Promise<void> {
  const sebaId = seed.users.seba;
  if (!sebaId) return;
  const seba: Actor = { orgId: seed.orgId, principal: { type: "human", id: sebaId } };
  const humans: Principal[] = (spec.room.humans ?? ["julia"]).flatMap((key) => (seed.users[key] ? [{ type: "human" as const, id: seed.users[key]! }] : []));

  const [existing] = await db.query<{ id: string }>("SELECT id FROM room WHERE org_id = $1 AND slug = $2", [seed.orgId, spec.room.slug]);
  let roomId = existing?.id ?? seed.rooms[spec.room.slug];
  if (roomId && spec.room.renameExisting) {
    await db.query("UPDATE room SET name = $2, description = $3, updated_at = now() WHERE id = $1", [roomId, spec.room.name, spec.room.description]);
  }
  if (!roomId) {
    const { room } = await rooms.createRoom(db, seba, {
      name: spec.room.name, slug: spec.room.slug, kind: "department", icon: spec.room.icon, description: spec.room.description
    });
    roomId = room.id;
  }
  seed.rooms[spec.room.slug] = roomId;
  await ensureRoomSkills(db, {
    orgId: seed.orgId, roomId,
    keys: spec.skills ?? defaultSkillsForRoom({ slug: spec.room.slug }),
    by: seba.principal
  });

  const agentIds = new Map<string, string>();
  for (const agent of spec.agents) {
    const id = await ensureAgent(db, seed.orgId, spec, agent);
    agentIds.set(agent.key, id);
    seed.agents[agent.seed.slug] = id;
    await saveProfile(db, seed.orgId, id, agent.key, {}, seba.principal);
  }
  await rooms.addMembers(db, seba, roomId, [
    ...humans.map((human) => ({ ...human, role: "editor" as const })),
    ...[...agentIds.values()].map((id) => ({ type: "agent" as const, id, role: "agent" as const }))
  ]);

  if (spec.room.dataResidency === "strict") {
    await writeDataPolicy(db, { orgId: seed.orgId, roomId, dataResidency: "strict", region: "eu", by: seba.principal });
  }

  const soul = await getSoul(db, seba, roomId);
  if (soul.source !== "room") {
    await saveSoul(db, seba, roomId, { baseVersion: 0, markdown: spec.soul.markdown, fields: spec.soul.fields, note: `Manifiesto del pack ${spec.department}` });
  }

  if (seed.samples === false) return;
  for (const workflow of spec.workflows) {
    const schedule = workflow.schedule;
    if (!schedule) continue;
    await db.tx((q) => createScheduleTx(q, seba, roomId!, {
      name: (schedule.legacy ?? workflow.definition.name).slice(0, 120), description: schedule.description, cron: schedule.cron, timezone: schedule.timezone,
      target: { type: "workflow", workflowId: workflow.definition.key, inputs: {} },
      seedKey: schedule.seedKey ?? `${spec.pack}:${workflow.definition.key}`, enabled: true, catchUp: "skip", overlap: "skip", jitterSeconds: 0
    }));
  }

  const key = `${spec.pack}.${spec.sample.type}`;
  const already = (await artifacts.listArtifacts(db, seba, roomId)).find((artifact) => artifact.type === spec.sample.type);
  if (already) {
    seed.artifacts[key] = already.id;
    return;
  }
  const authorId = agentIds.get(spec.sample.author) ?? [...agentIds.values()][0]!;
  const author: Actor = { orgId: seed.orgId, principal: { type: "agent", id: authorId } };
  const artifact = await artifacts.createArtifact(db, author, roomId, {
    type: spec.sample.type, title: spec.sample.title, content: spec.sample.content, note: "Pieza de ejemplo del pack"
  });
  seed.artifacts[key] = artifact.id;
  await messages.postMessage(db, author, roomId, {
    idempotencyKey: `seed:${spec.pack}:intro`, text: spec.sample.message, artifactRevisionId: artifact.currentRevisionId
  });
}
