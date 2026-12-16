import type { Queryable } from "../../lib/db.ts";
import {
  countStatuses,
  type DeskProgress,
  type PlanChange,
  type PlanGenerator,
  type PlanProposalStatus,
  type PlanProposalView,
  type PlanSource
} from "./plan-types.ts";

export interface ProposalRow {
  id: string;
  room_id: string;
  project_id: string;
  status: PlanProposalStatus;
  source: PlanSource;
  summary: string;
  reasoning: string;
  changes: unknown;
  signature?: string;
  generated_by_type: "human" | "agent";
  generated_by_id: string;
  generated_by_name: string;
  generator: PlanGenerator;
  decision_note: string;
  decided_by_type: string | null;
  decided_by_id: string | null;
  decided_by_name: string | null;
  decided_at: Date | string | null;
  created_at: Date | string;
}

export const PROPOSAL_COLUMNS =
  "id, room_id, project_id, status, source, summary, reasoning, changes, signature, generated_by_type, generated_by_id, generated_by_name, generator, decision_note, decided_by_type, decided_by_id, decided_by_name, decided_at, created_at";

export interface DeskPlanOverlay {
  progress: DeskProgress;
  pendingProposal: PlanProposalView | null;
  planProposals: PlanProposalView[];
}

function asJson<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  }
  return value as T;
}

const iso = (value: Date | string | null | undefined): string | null => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

export function toProposalView(row: ProposalRow): PlanProposalView {
  return {
    id: row.id,
    roomId: row.room_id,
    projectId: row.project_id,
    status: row.status,
    source: row.source,
    summary: row.summary,
    reasoning: row.reasoning ?? "",
    changes: asJson<PlanChange[]>(row.changes, []),
    generatedBy: { type: row.generated_by_type, id: row.generated_by_id, name: row.generated_by_name },
    generator: row.generator,
    createdAt: iso(row.created_at) ?? new Date(0).toISOString(),
    decidedBy: row.decided_by_type && row.decided_by_id
      ? { type: row.decided_by_type, id: row.decided_by_id, name: row.decided_by_name ?? "Alguien" }
      : null,
    decidedAt: iso(row.decided_at),
    decisionNote: row.decision_note ?? ""
  };
}

/** Avance, propuesta pendiente y últimas propuestas decididas de la mesa. */
export async function loadDeskPlanOverlay(
  q: Queryable,
  roomId: string,
  projectId: string | null,
  tasks: ReadonlyArray<{ status: string }>
): Promise<DeskPlanOverlay> {
  const counters = countStatuses(tasks);
  const base: DeskProgress = {
    projectId,
    ...counters,
    percent: counters.total ? Math.round((counters.done / counters.total) * 100) : 0,
    planChanges: 0,
    planProposalsAccepted: 0,
    lastPlanChangeAt: null,
    pendingProposalId: null
  };
  if (!projectId) return { progress: base, pendingProposal: null, planProposals: [] };

  const [pending] = await q.query<ProposalRow>(
    `SELECT ${PROPOSAL_COLUMNS} FROM desk_plan_proposal
      WHERE room_id = $1 AND project_id = $2 AND status = 'pending'
      ORDER BY created_at DESC LIMIT 1`,
    [roomId, projectId]
  );
  const recent = await q.query<ProposalRow>(
    `SELECT ${PROPOSAL_COLUMNS} FROM desk_plan_proposal
      WHERE room_id = $1 AND project_id = $2 AND status IN ('accepted', 'discarded')
      ORDER BY COALESCE(decided_at, created_at) DESC LIMIT 5`,
    [roomId, projectId]
  );
  const [stats] = await q.query<{ applied: number; accepted: number; last_at: Date | null }>(
    `SELECT COALESCE(SUM(jsonb_array_length(changes)), 0)::int AS applied,
            count(*)::int AS accepted,
            max(decided_at) AS last_at
       FROM desk_plan_proposal
      WHERE project_id = $1 AND status = 'accepted'`,
    [projectId]
  );
  const pendingView = pending ? toProposalView(pending) : null;
  return {
    progress: {
      ...base,
      planChanges: Number(stats?.applied ?? 0),
      planProposalsAccepted: Number(stats?.accepted ?? 0),
      lastPlanChangeAt: iso(stats?.last_at),
      pendingProposalId: pendingView?.id ?? null
    },
    pendingProposal: pendingView,
    planProposals: recent.map(toProposalView)
  };
}
