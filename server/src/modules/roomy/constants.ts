export const ROOMY_FEATURES = ["read", "create", "room_write", "wake"] as const;
export type RoomyFeature = (typeof ROOMY_FEATURES)[number];

export const ROOMY_DEFAULTS = {
  enabled: false,
  name: "Roomy",
  tone: "Curioso, cálido, directo y con opinión. Sigue el estilo de su dueño.",
  locale: "es-AR",
  hourlyReplyLimit: 40,
  dailyCostLimitUsd: 1,
  hourlyWakeLimit: 5
} as const;

export const ROOMY_ACTION_STATUSES = [
  "proposed",
  "pending_confirmation",
  "confirmed",
  "rejected",
  "cancelled",
  "executed",
  "failed"
] as const;
export type RoomyActionStatus = (typeof ROOMY_ACTION_STATUSES)[number];

export const ROOMY_TERMINAL_STATUSES: readonly RoomyActionStatus[] = ["rejected", "cancelled", "executed", "failed"];

export const emptyRoomyFeatures = (): Record<RoomyFeature, boolean> => ({
  read: false,
  create: false,
  room_write: false,
  wake: false
});
