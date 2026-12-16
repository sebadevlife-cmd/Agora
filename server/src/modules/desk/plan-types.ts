/** Tipos compartidos del rediseño de plan de la mesa. Sin dependencias de otros módulos. */

export type PlanOwnerRef = { type: "human" | "agent"; id: string };
export type PlanTaskStatus = "pendiente" | "en curso" | "en revision" | "bloqueado" | "listo";
export type PlanProposalStatus = "pending" | "accepted" | "discarded" | "superseded";
export type PlanGenerator = "model" | "deterministic" | "manual";
export type PlanSource = "pulse" | "manual" | "agent";

export interface PlanChangeCreate {
  kind: "create";
  title: string;
  owner?: PlanOwnerRef;
  status: "pendiente" | "en curso";
  reason: string;
  evidence: string;
}

export interface PlanChangeClose {
  kind: "close";
  taskId: string;
  reason: string;
  evidence: string;
}

export interface PlanChangeReassign {
  kind: "reassign";
  taskId: string;
  owner: PlanOwnerRef | null;
  reason: string;
  evidence: string;
}

export interface PlanChangeReplan {
  kind: "replan";
  taskId: string;
  status: "pendiente" | "en curso" | "en revision" | "bloqueado";
  note?: string;
  reason: string;
  evidence: string;
}

export interface PlanChangeReorder {
  kind: "reorder";
  taskIds: string[];
  reason: string;
  evidence: string;
}

export type PlanChange =
  | PlanChangeCreate
  | PlanChangeClose
  | PlanChangeReassign
  | PlanChangeReplan
  | PlanChangeReorder;

export interface PlanDraftInput {
  summary: string;
  reasoning: string;
  changes: unknown[];
}

export interface DeskProgress {
  projectId: string | null;
  total: number;
  done: number;
  open: number;
  pending: number;
  inProgress: number;
  inReview: number;
  blocked: number;
  percent: number;
  /** Cambios de plan aplicados por propuestas aceptadas. */
  planChanges: number;
  planProposalsAccepted: number;
  lastPlanChangeAt: string | null;
  pendingProposalId: string | null;
}

export interface PlanProposalView {
  id: string;
  roomId: string;
  projectId: string;
  status: PlanProposalStatus;
  source: PlanSource;
  summary: string;
  reasoning: string;
  changes: PlanChange[];
  generatedBy: { type: "human" | "agent"; id: string; name: string };
  generator: PlanGenerator;
  createdAt: string;
  decidedBy: { type: string; id: string; name: string } | null;
  decidedAt: string | null;
  decisionNote: string;
}

export interface PlanTaskState {
  id: string;
  title: string;
  status: PlanTaskStatus;
  skill: string | null;
  owner: { type: "human" | "agent"; id: string; name: string } | null;
  parentId: string | null;
  sequence: number;
  details: string;
  blockReason: string;
  createdAt: string;
  updatedAt: string;
}

export interface PlanMember {
  type: "human" | "agent";
  id: string;
  name: string;
  slug: string | null;
  role: string | null;
}

export interface PlanLastProposal {
  id: string;
  status: PlanProposalStatus;
  signature: string;
  createdAt: string;
}

export interface PlanWorkState {
  orgId: string;
  roomId: string;
  projectId: string;
  projectTitle: string;
  coordinator: { type: "human" | "agent"; id: string; name: string };
  tasks: PlanTaskState[];
  members: PlanMember[];
  progress: { total: number; done: number; open: number; pending: number; inProgress: number; inReview: number; blocked: number };
  signature: string;
  lastProposal: PlanLastProposal | null;
}

export interface PlanCounters {
  total: number;
  done: number;
  open: number;
  pending: number;
  inProgress: number;
  inReview: number;
  blocked: number;
}

/** Cuenta los estados de las tareas de un proyecto. */
export function countStatuses(tasks: ReadonlyArray<{ status: string }>): PlanCounters {
  const counters: PlanCounters = { total: tasks.length, done: 0, open: 0, pending: 0, inProgress: 0, inReview: 0, blocked: 0 };
  for (const task of tasks) {
    if (task.status === "listo") counters.done += 1;
    else counters.open += 1;
    if (task.status === "pendiente") counters.pending += 1;
    else if (task.status === "en curso") counters.inProgress += 1;
    else if (task.status === "en revision") counters.inReview += 1;
    else if (task.status === "bloqueado") counters.blocked += 1;
  }
  return counters;
}
