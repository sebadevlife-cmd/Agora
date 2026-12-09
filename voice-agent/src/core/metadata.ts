/** Metadata que Ágora manda en el dispatch explícito de LiveKit. */
export interface DispatchMetadata {
  orgId: string;
  roomId: string;
  agentId: string;
  agentName: string;
  role: "scribe" | "specialist";
  dispatchId: string;
  livekitRoom: string;
  apiUrl: string;
  token: string;
  tokenExpiresAt: string;
  policy: "addressed" | "push_to_talk";
  language: string;
}

const REQUIRED = ["orgId", "roomId", "agentId", "agentName", "role", "dispatchId", "apiUrl", "token"] as const;

export function parseMetadata(raw: string | undefined | null): DispatchMetadata {
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(raw ?? "") as Record<string, unknown>;
  } catch {
    throw new Error("La metadata del dispatch no es JSON: este worker sólo atiende dispatches de Ágora.");
  }
  for (const key of REQUIRED) {
    if (typeof value[key] !== "string" || !value[key]) throw new Error(`Falta «${key}» en la metadata del dispatch.`);
  }
  if (value.role !== "scribe" && value.role !== "specialist") throw new Error("Rol de agente desconocido en la metadata.");
  return {
    orgId: String(value.orgId),
    roomId: String(value.roomId),
    agentId: String(value.agentId),
    agentName: String(value.agentName),
    role: value.role,
    dispatchId: String(value.dispatchId),
    livekitRoom: String(value.livekitRoom ?? ""),
    apiUrl: String(value.apiUrl).replace(/\/$/, ""),
    token: String(value.token),
    tokenExpiresAt: String(value.tokenExpiresAt ?? new Date(Date.now() + 3_600_000).toISOString()),
    policy: value.policy === "push_to_talk" ? "push_to_talk" : "addressed",
    language: typeof value.language === "string" ? value.language : "es"
  };
}
