/** Eventos de trabajos de agente (sólo trabajos con sala y agente). */
export const AgentJobEvents = {
  queued: "agent.job_queued",
  started: "agent.job_started",
  progress: "agent.job_progress",
  finished: "agent.job_finished",
  failed: "agent.job_failed"
} as const;
