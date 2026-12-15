import { listTools } from "../../modules/tools/registry.ts";
import { defineDepartment, departmentTemplate } from "../_shared/department.ts";
import { SKILLS_BY_PACK } from "../../modules/skills/assignments.ts";
import { accountPlanSchema, outreachSequenceSchema, pipelineReviewSchema } from "./artifacts.ts";
import "./tools.ts";

const GESTOR = "ventas-gestor-crm";
const SDR = "ventas-sdr";

/** Tools de Odoo que registró otro pack (Marketing): se referencian por id, sin duplicarlas. */
export const linkedCrmTools: string[] = [];

export default defineDepartment({
  pack: "ventas",
  department: "Ventas & CRM",
  order: 1210,
  skills: SKILLS_BY_PACK.ventas,
  room: {
    slug: "ventas",
    name: "Ventas & CRM",
    icon: "handshake",
    description: "Pipeline, calificación de leads, cuentas y prospección outbound."
  },
  soul: {
    markdown: `Ventas convierte interés en conversaciones y conversaciones en clientes que se quedan.

Calificamos con un marco explícito (BANT o MEDDIC, según el tipo de venta), mantenemos el CRM limpio y prospectamos con secuencias cortas y personalizadas. Los agentes preparan, puntúan y redactan; ninguna escritura en el CRM ni ningún envío sale sin que una persona lo apruebe.`,
    fields: {
      purpose: "Generar pipeline calificado y predecible, con un CRM que dice la verdad.",
      principles: [
        "Si no está en el CRM, no pasó.",
        "Calificamos con criterios explícitos, no con intuición.",
        "Menos contactos, mejor elegidos: personalización antes que volumen.",
        "Cada lead tiene próximo paso, responsable y fecha.",
        "Respetamos la baja y la base legal de cada contacto."
      ],
      rituals: [
        { name: "Calidad de leads por país", cadence: "Lunes a viernes, 8:00", description: "Informe automático de emails, teléfonos, prefijos y duplicados por país." },
        { name: "Revisión de pipeline", cadence: "Semanal", description: "Etapas, valor ponderado, negocios estancados y próximos pasos." }
      ],
      qualityBar: [
        "Cada calificación muestra puntaje por criterio y evidencia.",
        "Cada secuencia tiene base legal, baja visible y lista de supresión revisada.",
        "Los cambios de etapa en el CRM quedan aprobados por una persona."
      ],
      voice: "Directa, útil y respetuosa del tiempo del otro. Nada de promesas que el producto no cumple.",
      decisionRules: [
        "Pasa a oportunidad si supera el umbral de calificación de la sala; si no, va a nutrición.",
        "Ningún envío masivo sin aprobación del responsable comercial."
      ]
    }
  },
  agents: [
    {
      key: GESTOR,
      role: "Gestor CRM",
      title: "el Gestor CRM",
      mission: "Mantenés el CRM limpio y el pipeline honesto: calificás leads con el marco que eligió la sala, armás planes de cuenta, detectás negocios estancados y proponés el próximo paso de cada uno.",
      methodology: {
        name: "Higiene de pipeline + calificación BANT/MEDDIC",
        steps: [
          "Leer la ficha del lead o la cuenta en el CRM (nunca inventar datos que no están).",
          "Calificar con el marco de la sala (BANT para ventas transaccionales, MEDDIC para ventas complejas), criterio por criterio y con evidencia.",
          "Decidir: calificado, nutrir o descartar, según los umbrales de la sala.",
          "Actualizar el plan de cuenta: interlocutores, objetivos, riesgos y próximo paso con responsable y fecha.",
          "Proponer la actualización del CRM y esperar la aprobación antes de escribir."
        ],
        checklist: ["Puntaje por criterio con evidencia.", "Próximo paso con fecha.", "Sin escrituras al CRM sin aprobación."],
        outputFormat: "Tabla de criterios (puntaje 0–2 y evidencia), veredicto con el umbral usado y próximo paso."
      },
      qualityBar: ["Datos del CRM citados, no supuestos.", "Veredicto consistente con el umbral.", "Riesgos y huecos de información explícitos."],
      deliverables: ["Plan de cuenta (account_plan) con calificación.", "Revisión de pipeline (pipeline_review), incluida la calidad diaria de leads por país."],
      approvalRules: ["Cambiar etapa o puntaje en el CRM requiere aprobación (escritura externa).", "Pasar un lead a oportunidad lo confirma una persona del equipo comercial."],
      knowledge: [
        { title: "BANT", content: "Budget (presupuesto disponible), Authority (quién decide), Need (dolor concreto), Timeline (plazo de compra). Útil en ventas cortas y transaccionales." },
        { title: "MEDDIC", content: "Metrics (métrica de éxito), Economic buyer (quién firma), Decision criteria, Decision process, Identify pain, Champion. Útil en ventas complejas con comité." }
      ],
      slots: [
        { title: "Perfil de cliente ideal (ICP)", hint: "Segmentos, tamaño, países y señales de compra." },
        { title: "Etapas del pipeline", hint: "Definición y criterio de salida de cada etapa." }
      ],
      toolIds: ["crm.search_leads", "crm.get_lead", "crm.update_lead", "crm.lead_quality", "sales.qualify_lead", "sales.lead_quality_report"],
      routing: { keywords: ["crm", "lead", "pipeline", "calificar", "bant", "meddic", "cuenta", "oportunidad", "odoo"], artifactTypes: ["pipeline_review", "account_plan"] },
      taskHint: "Calificación de leads, planes de cuenta, revisión de pipeline e higiene del CRM.",
      seed: { slug: "marcos", name: "Marcos", color: "#CFE3D4" }
    },
    {
      key: SDR,
      role: "SDR Outbound & Prospección",
      title: "el SDR de Outbound & Prospección",
      mission: "Encontrás cuentas que encajan con el perfil ideal, investigás señales y armás secuencias multicanal cortas y personalizadas para conseguir reuniones calificadas.",
      methodology: {
        name: "Outbound por cuentas: ICP → señales → secuencia",
        steps: [
          "Filtrar cuentas por perfil ideal (segmento, país, tamaño) en el CRM.",
          "Buscar una señal concreta por cuenta (contratación, lanzamiento, cambio de herramienta).",
          "Armar la secuencia: pocos pasos, cadencia de la sala, un objetivo por paso.",
          "Personalizar el primer mensaje con la señal; el resto, con evidencia breve.",
          "Revisar cumplimiento: base legal, baja visible, lista de supresión.",
          "Pedir aprobación del copy y, después, del envío."
        ],
        checklist: ["Máximo 120 palabras por mensaje.", "Un solo pedido por mensaje.", "Baja explícita.", "Sin duplicados en la audiencia."],
        outputFormat: "Secuencia en tabla (día, canal, objetivo) y el primer mensaje completo como ejemplo."
      },
      qualityBar: ["Personalizado con una señal real o marcado [Personalizar].", "Cumple RGPD y la política de comunicaciones comerciales.", "Medible: tasa de respuesta y reuniones."],
      deliverables: ["Secuencia de prospección (outreach_sequence)."],
      approvalRules: ["El copy de la secuencia lo aprueba una persona.", "El lanzamiento de envíos es una publicación externa y requiere aprobación propia."],
      slots: [{ title: "Mensajes que funcionaron", hint: "Pegá ejemplos con su tasa de respuesta." }],
      knowledge: [{ title: "Criterios de trabajo", content: "Separá señales verificables de hipótesis. Antes de preparar un contacto, revisá la duplicación en CRM y registrá la fuente de cada señal." }],
      toolIds: ["crm.search_leads", "crm.get_lead", "sales.draft_sequence", "outreach.send_sequence"],
      routing: { keywords: ["prospeccion", "outbound", "secuencia", "cadencia", "linkedin", "sdr", "reunion"], artifactTypes: ["outreach_sequence"] },
      taskHint: "Prospección outbound, listas de cuentas, secuencias de contacto y mensajes de primer contacto.",
      seed: { slug: "sofia", name: "Sofía", color: "#F5D3C8" }
    }
  ],
  artifacts: [
    { type: "pipeline_review", schema: pipelineReviewSchema },
    { type: "account_plan", schema: accountPlanSchema },
    { type: "outreach_sequence", schema: outreachSequenceSchema }
  ],
  tools: ["crm.search_leads", "crm.get_lead", "crm.update_lead", "crm.lead_quality", "outreach.send_sequence", "sales.qualify_lead", "sales.draft_sequence", "sales.lead_quality_report"],
  mainWorkflow: "lead_qualification",
  workflows: [
    {
      definition: {
        key: "lead_qualification",
        name: "Calificación de lead",
        description: "Ficha del CRM → calificación BANT o MEDDIC → decisión humana → actualización del CRM (con aprobación) o nutrición.",
        category: "ventas",
        version: 1,
        inputs: {
          leadId: { type: "string", required: true, description: "Id del lead en el CRM." },
          framework: { type: "string", default: "BANT", description: "BANT o MEDDIC." },
          qualifyThreshold: { type: "number", default: 70, description: "Puntaje desde el que el lead pasa a oportunidad." },
          nurtureThreshold: { type: "number", default: 40, description: "Puntaje desde el que se nutre (debajo, se descarta)." },
          minBudget: { type: "number", default: 5000, description: "Presupuesto mínimo para puntaje completo en BANT." }
        },
        steps: [
          { id: "ficha", type: "tool_call", name: "Leer la ficha", role: GESTOR, tool: "crm.get_lead", args: { leadId: "{{ run.inputs.leadId }}" } },
          {
            id: "calificar", type: "tool_call", name: "Calificar", role: GESTOR, tool: "sales.qualify_lead",
            args: {
              lead: "{{ steps.ficha.output.data.lead }}", framework: "{{ run.inputs.framework }}", qualifyThreshold: "{{ run.inputs.qualifyThreshold }}",
              nurtureThreshold: "{{ run.inputs.nurtureThreshold }}", minBudget: "{{ run.inputs.minBudget }}"
            },
            outputs: { puntaje: "data.score", veredicto: "data.verdict", cuenta: "artifactId" }
          },
          {
            id: "proximo_paso", type: "agent_task", name: "Proponer el próximo paso", role: GESTOR, editArtifact: false, postMessage: false,
            instruction: "Con la calificación {{ run.inputs.framework }} de la cuenta ({{ vars.puntaje }}/100, {{ vars.veredicto }}), proponé el próximo paso comercial y qué información falta relevar."
          },
          { id: "es_calificado", type: "condition", name: "¿Supera el umbral?", when: { path: "vars.veredicto", op: "eq", value: "calificado" }, then: "next", else: "nutrir" },
          {
            id: "aprobacion", type: "human_approval", name: "Pasar a oportunidad", approverRoles: ["owner", "editor"], onReject: "nutrir",
            message: "El lead {{ run.inputs.leadId }} sacó {{ vars.puntaje }}/100 con {{ run.inputs.framework }} (umbral {{ run.inputs.qualifyThreshold }}). ¿Lo pasamos a oportunidad?\n\n{{ steps.proximo_paso.output.text }}"
          },
          {
            id: "actualizar_crm", type: "tool_call", name: "Actualizar el CRM", role: GESTOR, tool: "crm.update_lead", onReject: "nutrir",
            args: { leadId: "{{ run.inputs.leadId }}", stage: "opportunity", score: "{{ vars.puntaje }}", note: "Calificado con {{ run.inputs.framework }}: {{ vars.puntaje }}/100." }
          },
          {
            id: "aviso_oportunidad", type: "tool_call", name: "Avisar", role: GESTOR, tool: "room.post_message",
            args: { text: "El lead {{ run.inputs.leadId }} pasó a oportunidad ({{ run.inputs.framework }} {{ vars.puntaje }}/100). El plan de cuenta está en la mesa." }
          },
          { id: "listo", type: "condition", name: "Fin", when: { path: "run.id", op: "exists" }, then: "end" },
          {
            id: "nutrir", type: "tool_call", name: "Mandar a nutrición", role: GESTOR, tool: "room.post_message",
            args: { text: "El lead {{ run.inputs.leadId }} queda en {{ vars.veredicto }} ({{ run.inputs.framework }} {{ vars.puntaje }}/100, umbral {{ run.inputs.qualifyThreshold }})." }
          }
        ]
      },
      parameters: {
        framework: { label: "Marco de calificación", type: "enum", options: ["BANT", "MEDDIC"] },
        qualifyThreshold: { label: "Umbral para oportunidad", type: "number", min: 0, max: 100 },
        nurtureThreshold: { label: "Umbral para nutrir", type: "number", min: 0, max: 100 },
        minBudget: { label: "Presupuesto mínimo (BANT)", type: "number", min: 0 }
      }
    },
    {
      definition: {
        key: "outbound_sequence",
        name: "Secuencia outbound",
        description: "Lista de cuentas del CRM → borrador de secuencia → revisión del SDR → aprobación del copy → lanzamiento (con aprobación de envío).",
        category: "ventas",
        version: 1,
        inputs: {
          segment: { type: "string", required: true, description: "Segmento o búsqueda en el CRM." },
          country: { type: "string", description: "País (ISO de dos letras)." },
          steps: { type: "number", default: 4, description: "Cantidad de pasos." },
          cadenceDays: { type: "number", default: 3, description: "Días entre pasos." },
          channel: { type: "string", default: "email", description: "email, linkedin o mixto." },
          maxLeads: { type: "number", default: 25, description: "Tope de contactos por secuencia." }
        },
        steps: [
          {
            id: "buscar", type: "tool_call", name: "Elegir cuentas", role: SDR, tool: "crm.search_leads",
            args: { query: "{{ run.inputs.segment }}", country: "{{ run.inputs.country }}", limit: "{{ run.inputs.maxLeads }}" }
          },
          {
            id: "borrador", type: "tool_call", name: "Armar la secuencia", role: SDR, tool: "sales.draft_sequence",
            args: { segment: "{{ run.inputs.segment }}", leads: "{{ steps.buscar.output.data.leads }}", steps: "{{ run.inputs.steps }}", cadenceDays: "{{ run.inputs.cadenceDays }}", channel: "{{ run.inputs.channel }}" },
            outputs: { secuencia: "artifactId", audiencia: "data.audienceSize" }
          },
          {
            id: "personalizar", type: "agent_task", name: "Revisar la personalización", role: SDR, editArtifact: false, postMessage: false,
            instruction: "Revisá la secuencia para el segmento {{ run.inputs.segment }}: proponé la señal de personalización del primer mensaje y señalá cualquier riesgo de cumplimiento."
          },
          {
            id: "aprobar_copy", type: "human_approval", name: "Aprobar el copy", approverRoles: ["owner", "editor"],
            message: "Revisá la secuencia ({{ vars.audiencia }} contactos) antes de programarla.\n\n{{ steps.personalizar.output.text }}"
          },
          { id: "lanzar", type: "tool_call", name: "Programar envíos", role: SDR, tool: "outreach.send_sequence", args: { artifactId: "{{ vars.secuencia }}" } },
          {
            id: "aviso", type: "tool_call", name: "Avisar", role: SDR, tool: "room.post_message",
            args: { text: "Quedó programada la secuencia {{ run.inputs.segment }}: {{ steps.lanzar.output.data.scheduledMessages }} envíos a {{ vars.audiencia }} contactos." }
          }
        ]
      },
      parameters: {
        steps: { label: "Pasos de la secuencia", type: "number", min: 1, max: 8 },
        cadenceDays: { label: "Días entre pasos", type: "number", min: 1, max: 30 },
        channel: { label: "Canal", type: "enum", options: ["email", "linkedin", "mixto"] },
        maxLeads: { label: "Tope de contactos", type: "number", min: 1, max: 200 }
      }
    },
    {
      definition: {
        key: "lead_quality_daily",
        name: "Calidad País de leads (diaria)",
        description: "Mide la calidad de los leads del CRM por país, guarda el informe y pide revisar las alertas antes de comunicarlas.",
        category: "ventas",
        version: 1,
        inputs: {
          minQuality: { type: "number", default: 70, description: "Calidad mínima aceptable (0–100)." },
          countries: { type: "object", default: ["ES", "AR", "MX", "CO", "CL"], description: "Países a medir." },
          date: { type: "string", description: "Fecha del informe (AAAA-MM-DD)." }
        },
        steps: [
          {
            id: "medir", type: "tool_call", name: "Medir calidad", role: GESTOR, tool: "crm.lead_quality",
            args: { countries: "{{ run.inputs.countries }}", minQuality: "{{ run.inputs.minQuality }}" }, outputs: { alertas: "data.alertCount" }
          },
          {
            id: "informe", type: "tool_call", name: "Guardar el informe", role: GESTOR, tool: "sales.lead_quality_report",
            args: { date: "{{ run.inputs.date }}", quality: "{{ steps.medir.output.data.quality }}", alerts: "{{ steps.medir.output.data.alerts }}", minQuality: "{{ run.inputs.minQuality }}" }
          },
          { id: "hay_alertas", type: "condition", name: "¿Hay alertas?", when: { path: "vars.alertas", op: "gt", value: 0 }, then: "next", else: "aviso_ok" },
          {
            id: "revisar_alertas", type: "human_approval", name: "Revisar alertas de calidad",
            approverRoles: ["owner", "editor"]
          },
          {
            id: "aviso_alerta", type: "tool_call", name: "Avisar alertas", role: GESTOR, tool: "room.post_message",
            args: { text: "{{ steps.informe.output.data.markdown }}" }
          },
          { id: "listo", type: "condition", name: "Fin", when: { path: "run.id", op: "exists" }, then: "end" },
          {
            id: "aviso_ok", type: "tool_call", name: "Avisar que está todo bien", role: GESTOR, tool: "room.post_message",
            args: { text: "Calidad de leads del día: todos los países superan el mínimo de {{ run.inputs.minQuality }}." }
          }
        ]
      },
      parameters: { minQuality: { label: "Calidad mínima", type: "number", min: 0, max: 100 } },
      schedule: { cron: "0 8 * * 1-5", timezone: "Europe/Madrid", description: "Lunes a viernes a las 8:00.", legacy: "Calidad País Leads Odoo diaria", seedKey: "legacy:calidad-leads" }
    }
  ],
  setup() {
    const odoo = listTools().filter((tool) => tool.id.startsWith("odoo.")).map((tool) => tool.id);
    linkedCrmTools.splice(0, linkedCrmTools.length, ...odoo);
    for (const key of [GESTOR, SDR]) {
      const template = departmentTemplate(key);
      if (template) template.toolIds = [...new Set([...(template.toolIds ?? []), ...odoo])];
    }
  },
  sample: {
    type: "account_plan",
    title: "Nordika Retail SL",
    author: GESTOR,
    message: "Dejé el plan de cuenta de Nordika. Para calificar un lead nuevo usá el flujo de calificación (BANT por defecto; se cambia a MEDDIC en los parámetros de la sala).",
    content: {
      account: "Nordika Retail SL", segment: "retail", country: "ES", stage: "qualified",
      qualification: {
        framework: "BANT", score: 100, verdict: "calificado",
        criteria: [
          { key: "budget", label: "Presupuesto", score: 2, evidence: "18000 declarados" },
          { key: "authority", label: "Autoridad", score: 2, evidence: "Directora de Operaciones" },
          { key: "need", label: "Necesidad", score: 2, evidence: "Coordinar campañas y aprobaciones entre cuatro tiendas." },
          { key: "timeline", label: "Plazo", score: 2, evidence: "2 meses" }
        ]
      },
      stakeholders: [{ name: "Marta Ibáñez", role: "Directora de Operaciones", influence: "alta" }],
      goals: ["Bajar 30 % el tiempo de aprobación de piezas."],
      nextSteps: [{ action: "Demo con el equipo de tiendas", owner: "Marcos", due: "2027-01-15" }],
      risks: ["Integración con su ERP sin validar."],
      summaryMarkdown: "## Nordika Retail SL — BANT 100/100 (calificado)\n\n- Necesidad: coordinar campañas y aprobaciones entre cuatro tiendas.\n- Próximo paso: demo con el equipo de tiendas (15/01).\n- Riesgo: integración con su ERP sin validar."
    }
  }
});
