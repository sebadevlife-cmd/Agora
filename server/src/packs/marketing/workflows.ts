import { registerWorkflowTemplate, type Step, type WorkflowDefinition } from "../../modules/packs/index.ts";

/**
 * Flujos del pack. Las piezas se arman con tools deterministas (marketing.*) para que el
 * resultado no dependa del modelo; los agentes aportan criterio en pasos agent_task que no
 * editan la mesa (editArtifact: false). Toda publicación, gasto o contacto pasa por una
 * aprobación humana: un paso human_approval o la aprobación propia de la tool.
 */

const think = (id: string, name: string, role: string, instruction: string, extra: Partial<Step> = {}): Step =>
  ({ id, type: "agent_task", name, role, instruction, editArtifact: false, ...extra }) as Step;

const tool = (id: string, name: string, toolId: string, args: Record<string, unknown>, extra: Partial<Step> = {}): Step =>
  ({ id, type: "tool_call", name, tool: toolId, args, ...extra }) as Step;

const COPY_FORMAT = "Separá cada variante con una línea en blanco: primera línea el gancho (máximo 40 caracteres), después el cuerpo y un llamado a la acción en voseo.";

/** Auditoría de marca → si no pasa, reescritura del guardián → pieza de creatividades. */
const brandGate = (copyStep: string, artStep: string, campaign: string, concept: string, variants: number, channel = "meta"): Step[] => [
  tool("brand_qa", "Auditoría de marca", "brand_qa.review", { text: `{{ steps.${copyStep}.output.text }}`, channel }),
  { id: "qa_ok", type: "condition", name: "¿Pasa la auditoría?", when: { path: "steps.brand_qa.output.data.passed", op: "eq", value: true }, then: "creatividades" },
  think("reescritura", "Reescritura del guardián de marca", "mkt-brand-guardian",
    "La auditoría de marca dio {{ steps.brand_qa.output.data.score }}/100. Observaciones: {{ steps.brand_qa.output.data.issues }}. " +
    `Reescribí las variantes de copy corrigiendo cada observación y conservá la idea original. ${COPY_FORMAT}`),
  tool("creatividades", "Pieza de creatividades", "marketing.creative_variants", {
    campaign, concept, variants,
    copy: `{{ steps.${copyStep}.output.text }}`,
    rewrite: "{{ steps.reescritura.output.text }}",
    images: `{{ steps.${artStep}.output.data.files }}`,
    brandQa: "{{ steps.brand_qa.output.data }}"
  })
];

const sprintPhase = (id: string, name: string, phase: string, extra: Record<string, unknown> = {}) =>
  tool(id, name, "marketing.sprint_board", { sprint: "{{ run.inputs.sprint }}", objective: "{{ run.inputs.objetivo }}", artifactId: "{{ vars.tablero }}", phase, ...extra });

export const growthSprint: WorkflowDefinition = {
  key: "growth_sprint",
  name: "Sprint de crecimiento (2 semanas)",
  description: "Hipótesis del lunes → generación de assets y copy → curaduría (auditoría de marca + aprobación humana) → despliegue en pausa y publicación aprobada → feedback con métricas → retro.",
  category: "marketing",
  version: 1,
  inputs: {
    sprint: { type: "string", required: true, description: "Nombre del sprint, p. ej. «Sprint 23 · Matrícula marzo»." },
    objetivo: { type: "string", required: true, description: "Objetivo medible del sprint." },
    inicio: { type: "string", description: "Lunes de inicio (AAAA-MM-DD); por defecto, hoy." },
    presupuesto: { type: "number", default: 2000, description: "Presupuesto total de medios del sprint (USD)." }
  },
  steps: [
    think("hipotesis", "Hipótesis del lunes", "mkt-growth-paid",
      "Es lunes de sprint «{{ run.inputs.sprint }}». Objetivo: {{ run.inputs.objetivo }}. Presupuesto de medios: {{ run.inputs.presupuesto }} USD. " +
      "Proponé entre 3 y 5 hipótesis, una por línea con viñeta, con la forma «Creemos que X hará Y; lo sabremos si Z», " +
      "su métrica principal (CPL, CTR, ROAS, LTV, Speed-to-Lead o Conversión) y el puntaje ICE."),
    tool("tablero", "Tablero del sprint", "marketing.sprint_board", {
      sprint: "{{ run.inputs.sprint }}", objective: "{{ run.inputs.objetivo }}", startsOn: "{{ run.inputs.inicio }}",
      hypothesesText: "{{ steps.hipotesis.output.text }}", phase: "hipotesis"
    }, { outputs: { tablero: "data.artifactId" } }),
    { id: "aprobar_hipotesis", type: "human_approval", name: "Aprobar hipótesis", message: "Revisá las hipótesis del tablero «{{ run.inputs.sprint }}» y aprobalas para pasar a generación." },
    sprintPhase("fase_generacion", "Pasar a generación", "generacion", { approveHypotheses: true }),
    {
      id: "generacion", type: "parallel", name: "Generación de assets",
      branches: [
        { name: "Copy", steps: [think("copy", "Copy de las variantes", "mkt-copy",
          `Escribí 3 variantes de copy para el sprint «{{ run.inputs.sprint }}» (objetivo: {{ run.inputs.objetivo }}), una por hipótesis aprobada. ${COPY_FORMAT}`)] },
        { name: "Arte", steps: [tool("arte", "Bocetos de imagen", "images.generate", { prompt: "{{ run.inputs.sprint }}: {{ run.inputs.objetivo }}", variants: 3, size: "1080x1080" })] },
        { name: "Medios", steps: [tool("medios", "Plan de anuncios", "marketing.ad_set_plan", { campaign: "{{ run.inputs.sprint }}", totalBudget: "{{ run.inputs.presupuesto }}", days: 14, channels: ["meta", "google"], variants: ["A", "B", "C"] })] }
      ]
    },
    ...brandGate("copy", "arte", "{{ run.inputs.sprint }}", "{{ run.inputs.objetivo }}", 3),
    sprintPhase("fase_curaduria", "Pasar a curaduría", "curaduria"),
    {
      id: "curaduria", type: "human_approval", name: "Curaduría humana",
      message: "Curaduría del sprint «{{ run.inputs.sprint }}»: revisá las creatividades (auditoría de marca {{ steps.brand_qa.output.data.score }}/100) y el plan de anuncios. Si aprobás, se crea el borrador en Meta y se pide aprobación para publicarlo.",
      onReject: "retro"
    },
    sprintPhase("fase_despliegue", "Pasar a despliegue", "despliegue"),
    tool("borrador_meta", "Borrador de campaña en Meta (en pausa)", "meta.create_campaign_draft", {
      name: "{{ run.inputs.sprint }} · Meta",
      adSets: [
        { name: "Prospección", dailyBudget: "{{ steps.medios.output.data.content.adSets.0.dailyBudget }}" },
        { name: "Retargeting", dailyBudget: "{{ steps.medios.output.data.content.adSets.1.dailyBudget }}" }
      ]
    }),
    tool("publicar", "Publicar campaña en Meta", "meta.publish_campaign", { campaignId: "{{ steps.borrador_meta.output.data.campaignId }}" }, { onReject: "fase_feedback" }),
    tool("automatizacion", "Activar automatización de leads (n8n)", "n8n.trigger_workflow", {
      webhookPath: "agora/sprint-desplegado", payload: { sprint: "{{ run.inputs.sprint }}", campaignId: "{{ steps.borrador_meta.output.data.campaignId }}" }
    }, { onReject: "next" }),
    sprintPhase("fase_feedback", "Pasar a feedback", "feedback"),
    { id: "espera_datos", type: "wait", name: "Esperar datos (24 h)", durationMs: 24 * 3_600_000 },
    tool("lectura", "Métricas de Meta", "meta.get_insights", {}),
    tool("kpis", "Informe de KPIs del sprint", "marketing.kpi_report", {
      from: "{{ steps.lectura.output.data.period.from }}", to: "{{ steps.lectura.output.data.period.to }}", meta: "{{ steps.lectura.output.data }}"
    }),
    think("retro", "Retro del sprint", "mkt-growth-paid",
      "Retro del sprint «{{ run.inputs.sprint }}». KPIs: {{ steps.kpis.output.data.kpis }}. Alertas: {{ steps.kpis.output.data.alerts }}. " +
      "Decidí qué hipótesis quedan validadas o descartadas, qué escalar, qué matar y qué cambiar en los prompts de creatividad del próximo sprint."),
    sprintPhase("cierre", "Cerrar el sprint", "retro")
  ]
};

export const campaignLaunch: WorkflowDefinition = {
  key: "campaign_launch",
  name: "Lanzamiento de campaña",
  description: "Brief → copy, arte y plan de medios en paralelo → auditoría de marca → aprobación → borradores en Meta y Google → publicación aprobada → checklist de tracking.",
  category: "marketing",
  version: 1,
  inputs: {
    campana: { type: "string", required: true, description: "Nombre de la campaña." },
    objetivo: { type: "string", required: true, description: "Objetivo medible." },
    oferta: { type: "string", description: "Oferta o producto." },
    audiencia: { type: "string", description: "Audiencia principal." },
    presupuesto: { type: "number", default: 3000, description: "Presupuesto total (USD)." },
    dias: { type: "number", default: 14, description: "Duración en días." }
  },
  steps: [
    tool("brief", "Brief de campaña", "marketing.campaign_brief", {
      campaign: "{{ run.inputs.campana }}", objective: "{{ run.inputs.objetivo }}", offer: "{{ run.inputs.oferta }}",
      audience: "{{ run.inputs.audiencia }}", channels: ["meta", "google"], budget: "{{ run.inputs.presupuesto }}"
    }),
    {
      id: "produccion", type: "parallel", name: "Producción",
      branches: [
        { name: "Copy", steps: [think("copy", "Copy de la campaña", "mkt-copy",
          `Escribí 2 variantes de copy para la campaña «{{ run.inputs.campana }}» (objetivo: {{ run.inputs.objetivo }}; oferta: {{ run.inputs.oferta }}; audiencia: {{ run.inputs.audiencia }}). ${COPY_FORMAT}`)] },
        { name: "Arte", steps: [tool("arte", "Bocetos de imagen", "images.generate", { prompt: "{{ run.inputs.campana }}: {{ run.inputs.objetivo }}", variants: 2, size: "1080x1350" })] },
        { name: "Medios", steps: [tool("plan", "Plan de anuncios", "marketing.ad_set_plan", { campaign: "{{ run.inputs.campana }}", totalBudget: "{{ run.inputs.presupuesto }}", days: "{{ run.inputs.dias }}", channels: ["meta", "google"] })] }
      ]
    },
    ...brandGate("copy", "arte", "{{ run.inputs.campana }}", "{{ run.inputs.objetivo }}", 2),
    { id: "aprobacion", type: "human_approval", name: "Aprobar la campaña", message: "Revisá el brief, las creatividades (marca {{ steps.brand_qa.output.data.score }}/100) y el plan de medios de «{{ run.inputs.campana }}». Si aprobás, se crean los borradores en pausa." },
    {
      id: "borradores", type: "parallel", name: "Borradores en pausa",
      branches: [
        { name: "Meta", steps: [tool("borrador_meta", "Borrador en Meta", "meta.create_campaign_draft", {
          name: "{{ run.inputs.campana }}",
          adSets: [
            { name: "Prospección", dailyBudget: "{{ steps.plan.output.data.content.adSets.0.dailyBudget }}" },
            { name: "Retargeting", dailyBudget: "{{ steps.plan.output.data.content.adSets.1.dailyBudget }}" }
          ]
        })] },
        { name: "Google", steps: [tool("borrador_google", "Borrador en Google Ads", "google_ads.create_campaign_draft", {
          name: "{{ run.inputs.campana }}", dailyBudget: "{{ steps.plan.output.data.content.adSets.2.dailyBudget }}", channel: "SEARCH"
        })] }
      ]
    },
    {
      id: "publicacion", type: "parallel", name: "Publicación (cada una con su aprobación)",
      branches: [
        { name: "Meta", steps: [tool("publicar_meta", "Publicar en Meta", "meta.publish_campaign", { campaignId: "{{ steps.borrador_meta.output.data.campaignId }}" }, { onReject: "next" })] },
        { name: "Google", steps: [tool("publicar_google", "Publicar en Google Ads", "google_ads.publish_campaign", { campaignResourceName: "{{ steps.borrador_google.output.data.campaignResourceName }}" }, { onReject: "next" })] }
      ]
    },
    think("tracking", "Checklist de tracking", "mkt-webmaster",
      "La campaña «{{ run.inputs.campana }}» está lista para salir. Armá la checklist de publicación: UTM por canal, eventos de conversión de GA4 y píxeles, formulario conectado al CRM y al speed-to-lead, y cómo se revierte. Marcá con ✔/✗ lo que falta verificar."),
    tool("aviso", "Avisar en la sala", "room.post_message", {
      text: "Campaña «{{ run.inputs.campana }}»: Meta {{ steps.publicar_meta.status }}, Google {{ steps.publicar_google.status }}. La checklist de tracking está en la conversación."
    }, { agent: "{{ steps.tracking.agentId }}" })
  ]
};

export const creativeVariantsAb: WorkflowDefinition = {
  key: "creative_variants_ab",
  name: "Variantes creativas con test A/B",
  description: "Copy y bocetos de 2 variantes → auditoría de marca → aprobación → borrador y publicación aprobada en Meta → espera de datos → ganadora por CTR con su confianza.",
  category: "marketing",
  version: 1,
  inputs: {
    campana: { type: "string", required: true, description: "Campaña a la que pertenecen las variantes." },
    concepto: { type: "string", required: true, description: "Idea o ángulo a testear." },
    presupuesto_diario: { type: "number", default: 30, description: "Presupuesto diario del test (USD)." }
  },
  steps: [
    {
      id: "produccion", type: "parallel", name: "Producción",
      branches: [
        { name: "Copy", steps: [think("copy", "Copy de las variantes A y B", "mkt-copy",
          `Escribí 2 variantes de copy (A y B) para «{{ run.inputs.campana }}» sobre esta idea: {{ run.inputs.concepto }}. Cada variante prueba un solo ángulo. ${COPY_FORMAT}`)] },
        { name: "Arte", steps: [tool("arte", "Bocetos A y B", "images.generate", { prompt: "{{ run.inputs.concepto }}", variants: 2, size: "1080x1350" })] }
      ]
    },
    ...brandGate("copy", "arte", "{{ run.inputs.campana }}", "{{ run.inputs.concepto }}", 2),
    { id: "aprobacion", type: "human_approval", name: "Aprobar las variantes", message: "Revisá las variantes A y B de «{{ run.inputs.campana }}» (marca {{ steps.brand_qa.output.data.score }}/100). Si aprobás, se crea el test en Meta en pausa." },
    tool("borrador", "Borrador del test en Meta", "meta.create_campaign_draft", {
      name: "{{ run.inputs.campana }} · Test A/B",
      adSets: [{ name: "Test A/B", dailyBudget: "{{ run.inputs.presupuesto_diario }}" }]
    }),
    tool("publicar", "Publicar el test", "meta.publish_campaign", { campaignId: "{{ steps.borrador.output.data.campaignId }}" }),
    { id: "esperar", type: "wait", name: "Juntar datos (72 h)", durationMs: 72 * 3_600_000 },
    tool("lectura", "Métricas por variante", "meta.get_insights", {
      level: "ad", campaignIds: ["{{ steps.borrador.output.data.campaignId }}"], adNames: ["{{ run.inputs.campana }} · A", "{{ run.inputs.campana }} · B"]
    }),
    tool("ganador", "Elegir la ganadora", "marketing.ab_winner", { campaign: "{{ run.inputs.campana }}", metric: "CTR", rows: "{{ steps.lectura.output.data.rows }}" }),
    tool("aviso", "Avisar en la sala", "room.post_message", { text: "Test A/B de «{{ run.inputs.campana }}»: {{ steps.ganador.output.summary }}" }, { agent: "{{ steps.copy.agentId }}" })
  ]
};

export const leadRecoveryCallCampaign: WorkflowDefinition = {
  key: "lead_recovery_call_campaign",
  name: "Campaña de recuperación de leads por voz",
  description: "Consulta al CRM por fechas y etapas → lista depurada → campaña con ventanas y reintentos → aprobación → llamadas con Retell → análisis post-llamada → actualización del CRM → informe.",
  category: "marketing",
  version: 1,
  inputs: {
    nombre: { type: "string", required: true, description: "Nombre de la campaña, p. ej. «Recuperación enero-marzo»." },
    desde: { type: "string", required: true, description: "Leads creados desde (AAAA-MM-DD)." },
    hasta: { type: "string", required: true, description: "Leads creados hasta (AAAA-MM-DD)." },
    etapas: { type: "object", default: ["Sin respuesta", "Perdido"], description: "Etapas del CRM a recuperar." },
    intentos: { type: "number", default: 3, description: "Intentos máximos por contacto." },
    espaciado_horas: { type: "number", default: 24, description: "Horas entre intentos." }
  },
  steps: [
    tool("crm", "Leads del CRM", "odoo.search_leads", { dateFrom: "{{ run.inputs.desde }}", dateTo: "{{ run.inputs.hasta }}", stages: "{{ run.inputs.etapas }}", limit: 2000 }),
    tool("lista", "Depurar la lista", "leads.prepare_call_list", { leads: "{{ steps.crm.output.data.leads }}", maxContacts: 2000, campaign: "{{ run.inputs.nombre }}" }),
    { id: "hay_contactos", type: "condition", name: "¿Hay a quién llamar?", when: { path: "steps.lista.output.data.stats.final", op: "gt", value: 0 }, then: "next", else: "end" },
    tool("campana", "Pieza de la campaña", "marketing.call_campaign", {
      name: "{{ run.inputs.nombre }}", dateFrom: "{{ run.inputs.desde }}", dateTo: "{{ run.inputs.hasta }}", stages: "{{ run.inputs.etapas }}",
      maxAttempts: "{{ run.inputs.intentos }}", spacingHours: "{{ run.inputs.espaciado_horas }}", stats: "{{ steps.lista.output.data.stats }}"
    }),
    think("guion", "Revisión del guion", "mkt-revops",
      "Campaña de recuperación «{{ run.inputs.nombre }}»: {{ steps.lista.output.summary }} " +
      "Revisá el guion del agente de voz (apertura, objetivos, objeciones y cierre) para leads que no avanzaron, y confirmá ventanas horarias y reintentos. Nombrá a los contactos sólo por su lead_ref."),
    {
      id: "aprobacion", type: "human_approval", name: "Aprobar la campaña de llamadas",
      message: "La campaña «{{ run.inputs.nombre }}» va a llamar a {{ steps.lista.output.data.stats.final }} contactos ({{ steps.lista.output.data.stats.duplicates }} duplicados y {{ steps.lista.output.data.stats.optOut }} bajas excluidos). Aprobá para lanzar las llamadas.",
      approverRoles: ["owner", "editor"]
    },
    tool("llamadas", "Lanzar llamadas (Retell)", "retell.create_batch_call", { name: "{{ run.inputs.nombre }}", contacts: "{{ steps.lista.output.data.contacts }}" }),
    tool("estado", "Campaña en curso", "marketing.call_campaign", {
      name: "{{ run.inputs.nombre }}", dateFrom: "{{ run.inputs.desde }}", dateTo: "{{ run.inputs.hasta }}", stages: "{{ run.inputs.etapas }}",
      maxAttempts: "{{ run.inputs.intentos }}", spacingHours: "{{ run.inputs.espaciado_horas }}", stats: "{{ steps.lista.output.data.stats }}",
      status: "running", batchId: "{{ steps.llamadas.output.data.batchId }}"
    }),
    { id: "espera", type: "wait", name: "Esperar las llamadas (4 h)", durationMs: 4 * 3_600_000 },
    tool("resultados", "Resultados de las llamadas", "retell.list_batch_results", { batchId: "{{ steps.llamadas.output.data.batchId }}", limit: 5000 }),
    tool("analisis", "Análisis post-llamada", "calls.analyze_results", {
      name: "{{ run.inputs.nombre }}", calls: "{{ steps.resultados.output.data.calls }}", leads: "{{ steps.lista.output.data.stats.final }}"
    }),
    { id: "hay_cambios", type: "condition", name: "¿Hay cambios para el CRM?", when: { path: "steps.analisis.output.data.crmUpdates", op: "empty" }, then: "informe" },
    tool("crm_update", "Actualizar el CRM", "odoo.update_leads", { updates: "{{ steps.analisis.output.data.crmUpdates }}" }),
    think("informe", "Informe post-campaña", "mkt-revops",
      "Informe de la campaña «{{ run.inputs.nombre }}»: {{ steps.analisis.output.summary }} Métricas: {{ steps.analisis.output.data.metrics }}. " +
      "Explicá qué funcionó en el guion, las objeciones más frecuentes, la precisión emocional (sentimiento) y los próximos pasos con los leads recuperados.")
  ]
};

export const speedToLead: WorkflowDefinition = {
  key: "speed_to_lead",
  name: "Speed-to-Lead (< 60 s)",
  description: "Lead nuevo (Typeform/landing) → alta en el CRM → llamada del agente de voz → medición contra 60 s → dossier por WhatsApp → actividad de seguimiento.",
  category: "marketing",
  version: 1,
  inputs: {
    nombre: { type: "string", required: true, description: "Nombre del contacto." },
    telefono: { type: "string", required: true, description: "Teléfono en formato internacional." },
    email: { type: "string", description: "Correo del contacto." },
    origen: { type: "string", default: "Typeform", description: "Formulario o canal de origen." },
    recibido: { type: "string", required: true, description: "Momento en que entró el lead (ISO 8601)." },
    formulario: { type: "string", default: "", description: "Formulario o interés declarado." }
  },
  steps: [
    tool("crm", "Alta en el CRM", "odoo.create_lead", {
      title: "{{ run.inputs.origen }} · {{ run.inputs.formulario }}", contactName: "{{ run.inputs.nombre }}", email: "{{ run.inputs.email }}",
      phone: "{{ run.inputs.telefono }}", source: "{{ run.inputs.origen }}"
    }),
    tool("llamada", "Llamada del agente de voz", "retell.create_phone_call", {
      to: "{{ run.inputs.telefono }}", ref: "{{ steps.crm.output.data.ref }}", contactName: "{{ run.inputs.nombre }}",
      variables: { ref: "{{ steps.crm.output.data.ref }}", origen: "{{ run.inputs.origen }}", interes: "{{ run.inputs.formulario }}" }
    }),
    tool("medicion", "Medir Speed-to-Lead", "marketing.speed_to_lead", { receivedAt: "{{ run.inputs.recibido }}", calledAt: "{{ steps.llamada.output.data.startedAt }}" }),
    tool("dossier", "Dossier por WhatsApp", "whatsapp.send_template", {
      to: "{{ run.inputs.telefono }}", template: "dossier_curso", contactName: "{{ run.inputs.nombre }}", variables: ["{{ run.inputs.formulario }}"]
    }, { onReject: "next" }),
    tool("actividad", "Seguimiento en el CRM", "odoo.create_activity", {
      leadId: "{{ steps.crm.output.data.leadId }}", type: "call", summary: "Seguimiento de speed-to-lead", note: "{{ steps.medicion.output.summary }}"
    }),
    tool("aviso", "Avisar en la sala", "room.post_message", {
      text: "Lead nuevo {{ steps.crm.output.data.ref }} ({{ run.inputs.origen }}): {{ steps.medicion.output.summary }}"
    })
  ]
};

export const dailyMarketingReport: WorkflowDefinition = {
  key: "daily_marketing_report",
  name: "Reporte diario de marketing",
  description: "Métricas de Meta, Google Ads y GA4 y errores de automatización → informe de KPIs con alertas → ajustes propuestos por el Media Buyer.",
  category: "marketing",
  version: 1,
  inputs: {
    desde: { type: "string", description: "Desde (AAAA-MM-DD); por defecto, ayer." },
    hasta: { type: "string", description: "Hasta (AAAA-MM-DD); por defecto, ayer." },
    cpl_meta: { type: "number", default: 25, description: "Meta de CPL (USD)." }
  },
  steps: [
    {
      id: "datos", type: "parallel", name: "Datos del día",
      branches: [
        { name: "Meta", steps: [tool("meta", "Meta Ads", "meta.get_insights", { dateFrom: "{{ run.inputs.desde }}", dateTo: "{{ run.inputs.hasta }}" })] },
        { name: "Google", steps: [tool("google", "Google Ads", "google_ads.report", { dateFrom: "{{ run.inputs.desde }}", dateTo: "{{ run.inputs.hasta }}" })] },
        { name: "GA4", steps: [tool("ga4", "GA4", "ga4.run_report", { dateFrom: "{{ run.inputs.desde }}", dateTo: "{{ run.inputs.hasta }}" })] },
        { name: "Automatizaciones", steps: [tool("n8n", "Errores de n8n", "n8n.monitor_executions", { status: "error", limit: 20 })] }
      ]
    },
    tool("kpis", "Informe de KPIs", "marketing.kpi_report", {
      from: "{{ steps.meta.output.data.period.from }}", to: "{{ steps.meta.output.data.period.to }}",
      meta: "{{ steps.meta.output.data }}", google: "{{ steps.google.output.data }}", ga4: "{{ steps.ga4.output.data }}", cplTarget: "{{ run.inputs.cpl_meta }}"
    }),
    think("ajustes", "Ajustes del día", "mkt-media-buyer",
      "Reporte diario ({{ steps.kpis.output.data.kpis }}). Alertas: {{ steps.kpis.output.data.alerts }}. Automatizaciones: {{ steps.n8n.output.summary }} " +
      "Proponé los ajustes de hoy: qué pausar, qué escalar, qué variante probar y qué prompt de creatividad cambiar. Todo cambio de presupuesto queda como propuesta para aprobar.")
  ]
};

export const contentCalendarMonthly: WorkflowDefinition = {
  key: "content_calendar_monthly",
  name: "Calendario de contenidos mensual",
  description: "Temas del mes → calendario por canal y pilar → briefs de SEO → auditoría de marca → aprobación → borrador de newsletter.",
  category: "marketing",
  version: 1,
  inputs: {
    mes: { type: "string", required: true, description: "Mes (AAAA-MM)." },
    pilares: { type: "object", default: ["Producto", "Testimonios", "Educativo"], description: "Pilares de contenido." },
    publicaciones: { type: "number", default: 3, description: "Publicaciones por semana." },
    lista_email: { type: "number", default: 2, description: "Id de la lista de correo para la newsletter." }
  },
  steps: [
    think("ideas", "Temas del mes", "mkt-content-architect",
      "Proponé los temas de contenido de {{ run.inputs.mes }} repartidos en los pilares {{ run.inputs.pilares }}, uno por línea con viñeta, concretos y en la voz de la marca. Pensá en Instagram, newsletter y blog."),
    tool("calendario", "Calendario del mes", "marketing.content_calendar", {
      month: "{{ run.inputs.mes }}", pillars: "{{ run.inputs.pilares }}", postsPerWeek: "{{ run.inputs.publicaciones }}", topicsText: "{{ steps.ideas.output.text }}"
    }),
    think("seo", "Briefs de SEO", "mkt-seo",
      "Del calendario de {{ run.inputs.mes }} elegí 2 temas para artículos del blog y armá su brief: intención, palabra clave principal, preguntas a responder, estructura H2/H3, enlaces internos y llamado a la acción."),
    tool("brand_qa", "Auditoría de marca", "brand_qa.review", { text: "{{ steps.ideas.output.text }}", channel: "organic" }),
    { id: "aprobacion", type: "human_approval", name: "Aprobar el calendario", message: "Revisá el calendario de {{ run.inputs.mes }} (marca {{ steps.brand_qa.output.data.score }}/100) y los briefs de SEO. Si aprobás, se arma el borrador de la newsletter." },
    tool("newsletter", "Borrador de newsletter", "mailing.create_campaign_draft", {
      name: "Newsletter {{ run.inputs.mes }}", subject: "Lo que viene en {{ run.inputs.mes }}",
      html: "<p>Lo que viene este mes:</p><p>{{ steps.ideas.output.text }}</p>", listIds: ["{{ run.inputs.lista_email }}"]
    }),
    tool("aviso", "Avisar en la sala", "room.post_message", {
      text: "Calendario de {{ run.inputs.mes }} aprobado. {{ steps.newsletter.output.summary }}"
    }, { agent: "{{ steps.ideas.agentId }}" })
  ]
};

const gtmInputs: WorkflowDefinition["inputs"] = {
  campaignId: { type: "string", required: true, description: "ID de la campaña de Prospección" },
  campaignVersion: { type: "number", required: true, description: "Versión de la campaña" },
  contactId: { type: "string", required: true, description: "ID del contacto" },
  version: { type: "number", required: true, description: "Versión de la ficha" }
};
const gtmTarget = {
  campaignId: "{{ run.inputs.campaignId }}", campaignVersion: "{{ run.inputs.campaignVersion }}",
  contactId: "{{ run.inputs.contactId }}", version: "{{ run.inputs.version }}"
};

export const prepareLead: WorkflowDefinition = {
  key: "gtm_prepare_lead", name: "Preparar contacto de Prospección", category: "marketing", version: 1,
  description: "Rocío verifica el correo, Axel evalúa el encaje, Joaquín prepara el borrador y Tomás revisa los próximos pasos.",
  inputs: gtmInputs,
  steps: [
    tool("verificar", "Verificar con Hunter", "gtm.verify", gtmTarget, { role: "mkt-revops" }),
    { id: "verificado", type: "condition", name: "¿Dirección válida?", when: { path: "steps.verificar.output.data.verified", op: "eq", value: "valid" }, then: "next", else: "plan" },
    tool("calificar", "Puntuar encaje", "gtm.qualify", { ...gtmTarget, version: "{{ steps.verificar.output.data.version }}", byScore: true }, { role: "mkt-sdr" }),
    { id: "descartado", type: "condition", name: "¿Ya se descartó?", when: { path: "steps.calificar.output.data.priority", op: "eq", value: "discard" }, then: "plan" },
    tool("redactar", "Preparar borrador y respetar ediciones", "gtm.draft", { ...gtmTarget, version: "{{ steps.calificar.output.data.version }}", fromProfile: true }, { role: "mkt-copy" }),
    tool("plan", "Revisar próximos pasos", "gtm.plan", { campaignId: gtmTarget.campaignId }, { role: "mkt-automation" })
  ]
};

export const syncLead: WorkflowDefinition = {
  key: "gtm_sync_replies", name: "Revisar respuestas de Prospección", category: "marketing", version: 1,
  description: "Lucía comprueba los hilos del contacto en Gmail con autorización del titular.",
  inputs: gtmInputs,
  steps: [tool("bandeja", "Consultar respuestas en Gmail", "gtm.sync_replies", gtmTarget, { role: "mkt-lifecycle" })]
};

export const marketingWorkflows = [prepareLead, syncLead, growthSprint, campaignLaunch, creativeVariantsAb, leadRecoveryCallCampaign, speedToLead, dailyMarketingReport, contentCalendarMonthly];

for (const workflow of marketingWorkflows) registerWorkflowTemplate(workflow);
