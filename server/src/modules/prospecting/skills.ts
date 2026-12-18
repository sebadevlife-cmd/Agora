// The same manifest drives the agent template, contextual instructions and server policy.
export const skills = [
  {
    id: "market_research",
    role: "mkt-growth-paid",
    tools: ["site"],
    keywords: ["ICP", "mercado objetivo"],
    task: "Contrastá la oferta y el ICP con la portada. Separá hechos e hipótesis y proponé un segmento medible.",
  },
  {
    id: "lead_discovery",
    role: "mkt-sdr",
    tools: ["discover"],
    keywords: ["prospectar", "buscar leads"],
    task: "Buscá una sola página por vez. Revisá duplicados y bajas. Pasá los IDs nuevos a RevOps.",
  },
  {
    id: "lead_enrichment",
    role: "mkt-revops",
    tools: ["verify", "site", "evidence", "crm"],
    keywords: ["enriquecer", "verificar correo"],
    task: "Comprobá el dominio y citá una señal literal reciente. Verificá en Hunter. Proponé el alta en GHL solo para contactos interesados o con cita.",
  },
  {
    id: "lead_qualification",
    role: "mkt-sdr",
    tools: ["qualify"],
    keywords: ["calificar leads", "cualificar leads"],
    task: "Revisá la puntuación y fuentes. Justificá la prioridad o descartá por falta de encaje. Pasá el contexto al copy.",
  },
  {
    id: "outreach_copywriting",
    role: "mkt-copy",
    tools: ["draft"],
    keywords: ["correo de prospección", "secuencia de contacto"],
    task: "Personalizá solo el paso pendiente con una señal comprobada, valor y una pregunta. El propietario revisa y autoriza en Prospección.",
  },
  {
    id: "deliverability",
    role: "mkt-mailing",
    tools: ["health"],
    keywords: ["entregabilidad", "rebotes"],
    task: "Revisá registros DNS, volumen y bajas. Una consulta DNS no acredita entrega. Ante incidencias recomendá pausar.",
  },
  {
    id: "campaign_orchestration",
    role: "mkt-automation",
    tools: ["plan"],
    keywords: ["orquestar prospección", "pipeline GTM"],
    task: "Identificá el siguiente responsable por estado, priorizá respuestas y señalá bloqueos. Respetá el presupuesto, las bajas y la aprobación del propietario.",
  },
  {
    id: "conversation_management",
    role: "mkt-lifecycle",
    tools: ["sync_replies", "reply_draft", "slots"],
    keywords: ["respuestas de leads", "bandeja GTM"],
    task: "Sincronizá respuestas de una ficha. Respetá las bajas. Para negociar una cita ofrecé dos huecos con zona horaria. Dejá un borrador para revisión humana.",
  },
  {
    id: "meeting_booking",
    role: "mkt-sdr",
    tools: ["slots", "book", "crm"],
    keywords: ["agendar cita", "reunión con lead"],
    task: "Solo con aceptación de un horario concreto, consultá disponibilidad y pedí aprobación de la invitación. Confirmá tras recibir el ID de Calendar y proponé el alta en GHL.",
  },
];
export function skillIds(key: string) {
  const roles = skills.filter((s) => s.role === key);
  return roles.length
    ? [...new Set(["pipeline", "contact", ...roles.flatMap((s) => s.tools)])].map((id) => "gtm." + id)
    : [];
}
export const gtmIntent = (text: string) =>
  /\bgtm\b|prospec|leads?\b|\bicp\b|hunter|enriquec|calificar|cualificar|entregabilidad|rebotes|agendar|seguimiento|go.?to.?market|campaña|outreach|correo|gmail|cita|pipeline|ghl\b|calendar|bandeja|contactos?|dominio|mercado objetivo|spf|dkim|dmarc/i.test(
    text,
  );

export function selectGtmTools(ids: string[], room: string, text: string) {
  if (room !== "marketing" || !gtmIntent(text)) return ids.filter((id) => !id.startsWith("gtm."));
  // A dedicated prospecting request must not route around the guarded tools via other connectors.
  if (ids.includes("gtm.pipeline") && /\bgtm\b|prospecci[oó]n|\bhunter\b/i.test(text))
    return ids.filter((id) => id.startsWith("gtm.") || id === "session.deliver");
  return ids;
}
