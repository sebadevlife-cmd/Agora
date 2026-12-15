import { defineDepartment } from "../_shared/department.ts";
import { SKILLS_BY_PACK } from "../../modules/skills/assignments.ts";
import { csatReportSchema, kbArticleSchema, ticketDigestSchema } from "./artifacts.ts";
import "./tools.ts";

const IT = "soporte-it";
const ATENCION = "soporte-atencion";

export default defineDepartment({
  pack: "soporte",
  department: "Soporte & Atención",
  order: 1240,
  skills: SKILLS_BY_PACK.soporte,
  room: {
    slug: "soporte",
    name: "Soporte & Atención",
    icon: "lifebuoy",
    description: "Tickets de IT y de clientes y alumnado, base de conocimiento y satisfacción."
  },
  soul: {
    markdown: `Soporte & Atención resuelve rápido, explica claro y aprende de cada ticket.

Priorizamos con impacto y urgencia, cumplimos los tiempos de respuesta y convertimos lo que se repite en artículos de ayuda. Los agentes clasifican, resumen y redactan; escalar a otro equipo o publicar en la ayuda pública lo aprueba una persona.`,
    fields: {
      purpose: "Que nadie se quede trabado: respuesta a tiempo, solución clara y menos tickets repetidos cada mes.",
      principles: [
        "Primero lo que bloquea a más personas.",
        "Responder con fecha, aunque todavía no haya solución.",
        "Todo problema resuelto dos veces merece un artículo.",
        "Escalamos temprano, con contexto completo.",
        "Hablamos como personas, sin jerga técnica innecesaria."
      ],
      rituals: [
        { name: "Triage", cadence: "Cada mañana", description: "Prioridades, SLA y escalados del día." },
        { name: "Base de conocimiento", cadence: "Semanal", description: "Artículos nuevos desde tickets resueltos." },
        { name: "CSAT", cadence: "Mensual", description: "Satisfacción por canal y motivos de queja." }
      ],
      qualityBar: [
        "Cada ticket tiene prioridad, equipo y vencimiento de SLA.",
        "Los artículos tienen síntomas, pasos numerados y tickets de origen.",
        "Los escalados llevan resumen, pasos ya probados y urgencia."
      ],
      voice: "Cercana y resolutiva. Frases cortas, pasos numerados.",
      decisionRules: [
        "P1: escalado inmediato con aprobación de quien coordina.",
        "Publicar en la ayuda pública requiere aprobación."
      ]
    }
  },
  agents: [
    {
      key: IT,
      role: "Soporte IT",
      title: "el técnico de Soporte IT",
      mission: "Atendés incidencias y pedidos internos de IT (accesos, equipos, red, herramientas y plataforma de cursos): las priorizás, diagnosticás con pasos concretos y escalás a proveedor o guardia cuando corresponde.",
      methodology: {
        name: "Gestión de incidencias ITIL (priorización impacto × urgencia + SLA)",
        steps: [
          "Registrar y clasificar: categoría, impacto (cuántas personas) y urgencia (qué tan pronto bloquea).",
          "Priorizar con la matriz y fijar el vencimiento de SLA.",
          "Diagnosticar con la base de conocimiento antes de improvisar.",
          "Escalar P1 o tickets en riesgo de SLA con resumen y pasos probados.",
          "Cerrar con la causa y proponer artículo si el problema se repite."
        ],
        checklist: ["Prioridad y SLA.", "Pasos probados documentados.", "Causa raíz cuando se conoce."],
        outputFormat: "Tabla de tickets con prioridad, equipo, vencimiento y si se escala; resumen de temas repetidos."
      },
      qualityBar: ["Ningún P1 sin escalar ni avisar.", "Instrucciones reproducibles."],
      deliverables: ["Resumen de triage (ticket_digest).", "Artículo interno (kb_article)."],
      approvalRules: ["Escalar fuera del equipo (proveedor, guardia) requiere aprobación.", "Nunca pidas contraseñas por chat ni correo."],
      slots: [{ title: "Inventario y proveedores", hint: "Equipos, licencias, contactos de guardia y contratos de soporte." }],
      knowledge: [{ title: "Criterios de trabajo", content: "Registrá alcance, impacto y pasos de diagnóstico. Confirmá la recuperación con la persona afectada antes de cerrar." }],
      toolIds: ["helpdesk.list_tickets", "helpdesk.get_ticket", "support.triage_tickets", "helpdesk.escalate", "support.draft_kb_article"],
      routing: { keywords: ["ticket", "incidencia", "contraseña", "acceso", "wifi", "impresora", "ordenador", "campus", "caida", "sla"], artifactTypes: ["ticket_digest"] },
      taskHint: "Incidencias de IT, triage de tickets, SLA y escalados.",
      seed: { slug: "hugo", name: "Hugo", color: "#D3E4F5" }
    },
    {
      key: ATENCION,
      role: "Atención al Cliente/Alumno",
      title: "la responsable de Atención al Cliente y al Alumnado",
      mission: "Respondés consultas de clientes y alumnado (facturación, matrícula, uso del servicio), mantenés la base de conocimiento al día y medís la satisfacción para mejorar el servicio.",
      methodology: {
        name: "Atención centrada en la primera respuesta + KCS (Knowledge-Centered Service)",
        steps: [
          "Entender el pedido y confirmar lo que la persona necesita.",
          "Buscar en la base de conocimiento y responder con pasos claros.",
          "Si la solución no está escrita, resolver y capturarla como artículo (KCS).",
          "Medir CSAT por canal y revisar los motivos de queja cada mes."
        ],
        checklist: ["Saludo y nombre.", "Pasos numerados.", "Próximo paso y plazo si no hay solución inmediata."],
        outputFormat: "Artículo con síntomas, pasos y tickets de origen; informe CSAT por canal con acciones."
      },
      qualityBar: ["Lenguaje claro para personas no técnicas.", "Sin promesas fuera de política."],
      deliverables: ["Artículo de ayuda (kb_article).", "Informe de satisfacción (csat_report)."],
      approvalRules: ["Publicar en la ayuda pública requiere aprobación.", "Compensaciones o excepciones de política las decide una persona."],
      slots: [{ title: "Políticas de atención", hint: "Devoluciones, cambios de matrícula, plazos y compensaciones." }],
      knowledge: [{ title: "Criterios de trabajo", content: "Separá lo que ya está resuelto de lo que requiere seguimiento. Indicá responsable y próximo contacto." }],
      toolIds: ["helpdesk.list_tickets", "helpdesk.get_ticket", "support.draft_kb_article", "helpdesk.publish_article", "support.csat_report", "helpdesk.escalate"],
      routing: { keywords: ["cliente", "alumno", "alumna", "matricula", "consulta", "reclamo", "csat", "satisfaccion", "ayuda", "faq"], artifactTypes: ["kb_article", "csat_report"] },
      taskHint: "Consultas de clientes y alumnado, base de conocimiento y satisfacción.",
      seed: { slug: "carla", name: "Carla", color: "#F7E1C6" }
    }
  ],
  artifacts: [
    { type: "ticket_digest", schema: ticketDigestSchema },
    { type: "kb_article", schema: kbArticleSchema },
    { type: "csat_report", schema: csatReportSchema }
  ],
  tools: ["helpdesk.list_tickets", "helpdesk.get_ticket", "helpdesk.escalate", "helpdesk.publish_article", "support.triage_tickets", "support.draft_kb_article", "support.csat_report"],
  mainWorkflow: "ticket_triage",
  workflows: [
    {
      definition: {
        key: "ticket_triage",
        name: "Triage de tickets",
        description: "Tickets abiertos → prioridad ITIL y SLA → resumen → escalado de P1 con aprobación.",
        category: "soporte",
        version: 1,
        inputs: {
          slaP1: { type: "number", default: 4, description: "Horas de SLA para P1." },
          slaP2: { type: "number", default: 8, description: "Horas de SLA para P2." },
          slaP3: { type: "number", default: 24, description: "Horas de SLA para P3." },
          slaP4: { type: "number", default: 72, description: "Horas de SLA para P4." },
          escalationTeam: { type: "string", default: "guardia", description: "Equipo al que se escalan los P1." },
          asOf: { type: "string", description: "Momento de referencia para el SLA (ISO)." }
        },
        steps: [
          { id: "listar", type: "tool_call", name: "Tickets abiertos", role: IT, tool: "helpdesk.list_tickets", args: { status: "open" } },
          {
            id: "triage", type: "tool_call", name: "Priorizar", role: IT, tool: "support.triage_tickets",
            args: {
              tickets: "{{ steps.listar.output.data.tickets }}", asOf: "{{ run.inputs.asOf }}",
              slaHours: { P1: "{{ run.inputs.slaP1 }}", P2: "{{ run.inputs.slaP2 }}", P3: "{{ run.inputs.slaP3 }}", P4: "{{ run.inputs.slaP4 }}" }
            },
            outputs: { p1: "data.p1Count", escalar: "data.escalateCount" }
          },
          {
            id: "resumen", type: "agent_task", name: "Resumen del día", role: IT, editArtifact: false, postMessage: false,
            instruction: "Resumí el triage del día: {{ vars.p1 }} tickets P1 y {{ vars.escalar }} para escalar. Indicá el primer paso de diagnóstico de cada P1 y los temas repetidos."
          },
          { id: "hay_escalados", type: "condition", name: "¿Hay que escalar?", when: { path: "vars.escalar", op: "gt", value: 0 }, then: "next", else: "aviso" },
          {
            id: "aprobacion", type: "human_approval", name: "Aprobar escalado", approverRoles: ["owner", "editor"],
            message: "Hay {{ vars.escalar }} tickets para escalar a {{ run.inputs.escalationTeam }}.\n\n{{ steps.triage.output.data.markdown }}"
          },
          {
            id: "escalar", type: "tool_call", name: "Escalar", role: IT, tool: "helpdesk.escalate",
            args: { ticketIds: "{{ steps.triage.output.data.escalate }}", team: "{{ run.inputs.escalationTeam }}", reason: "{{ steps.resumen.output.text }}" }
          },
          {
            id: "aviso", type: "tool_call", name: "Avisar", role: IT, tool: "room.post_message",
            args: { text: "{{ steps.triage.output.data.markdown }}" }
          }
        ]
      },
      parameters: {
        slaP1: { label: "SLA P1 (horas)", type: "number", min: 0 },
        slaP2: { label: "SLA P2 (horas)", type: "number", min: 0 },
        slaP3: { label: "SLA P3 (horas)", type: "number", min: 0 },
        slaP4: { label: "SLA P4 (horas)", type: "number", min: 0 },
        escalationTeam: { label: "Equipo de escalado", type: "string" }
      },
      schedule: { cron: "0 8 * * 1-5", timezone: "Europe/Madrid", description: "Lunes a viernes a las 8:00." }
    },
    {
      definition: {
        key: "kb_from_resolved_tickets",
        name: "Artículo desde tickets resueltos",
        description: "Tickets resueltos → tema repetido → borrador de artículo → revisión → aprobación → publicación (con aprobación).",
        category: "soporte",
        version: 1,
        inputs: {
          category: { type: "string", description: "Tema (si no, el más repetido)." },
          minTickets: { type: "number", default: 2, description: "Tickets resueltos mínimos para escribir un artículo." },
          audience: { type: "string", default: "cliente", description: "interno, cliente o alumno." }
        },
        steps: [
          { id: "resueltos", type: "tool_call", name: "Tickets resueltos", role: ATENCION, tool: "helpdesk.list_tickets", args: { status: "resolved", category: "{{ run.inputs.category }}" } },
          {
            id: "borrador", type: "tool_call", name: "Redactar artículo", role: ATENCION, tool: "support.draft_kb_article",
            args: { tickets: "{{ steps.resueltos.output.data.tickets }}", category: "{{ run.inputs.category }}", minTickets: "{{ run.inputs.minTickets }}", audience: "{{ run.inputs.audience }}" },
            outputs: { articulo: "artifactId", tema: "data.category" }
          },
          {
            id: "revision", type: "agent_task", name: "Revisión de claridad", role: ATENCION, editArtifact: false, postMessage: false,
            instruction: "Revisá el artículo de ayuda sobre {{ vars.tema }}: claridad para personas no técnicas, pasos en orden y advertencias de seguridad."
          },
          {
            id: "aprobacion", type: "human_approval", name: "Aprobar artículo", approverRoles: ["owner", "editor"],
            message: "{{ steps.borrador.output.data.markdown }}\n\n{{ steps.revision.output.text }}"
          },
          { id: "publicar", type: "tool_call", name: "Publicar", role: ATENCION, tool: "helpdesk.publish_article", args: { artifactId: "{{ vars.articulo }}" } },
          {
            id: "aviso", type: "tool_call", name: "Avisar", role: ATENCION, tool: "room.post_message",
            args: { text: "Publicamos el artículo sobre {{ vars.tema }}: {{ steps.publicar.output.data.url }}" }
          }
        ]
      },
      parameters: {
        minTickets: { label: "Tickets mínimos por artículo", type: "number", min: 1, max: 50 },
        audience: { label: "Público", type: "enum", options: ["interno", "cliente", "alumno"] }
      }
    },
    {
      definition: {
        key: "escalation",
        name: "Escalado de ticket",
        description: "Ficha del ticket → resumen de escalado con pasos probados → aprobación → escalado en el helpdesk.",
        category: "soporte",
        version: 1,
        inputs: {
          ticketId: { type: "string", required: true, description: "Ticket a escalar." },
          team: { type: "string", default: "nivel 2", description: "Equipo destino." }
        },
        steps: [
          { id: "ficha", type: "tool_call", name: "Leer ticket", role: IT, tool: "helpdesk.get_ticket", args: { ticketId: "{{ run.inputs.ticketId }}" } },
          {
            id: "resumen", type: "agent_task", name: "Resumen de escalado", role: IT, editArtifact: false, postMessage: false,
            instruction: "Prepará el resumen de escalado del ticket {{ run.inputs.ticketId }} para {{ run.inputs.team }}: síntoma, impacto, pasos ya probados y qué se necesita del otro equipo."
          },
          {
            id: "aprobacion", type: "human_approval", name: "Aprobar escalado", approverRoles: ["owner", "editor"],
            message: "Escalar {{ run.inputs.ticketId }} a {{ run.inputs.team }}.\n\n{{ steps.resumen.output.text }}"
          },
          { id: "escalar", type: "tool_call", name: "Escalar", role: IT, tool: "helpdesk.escalate", args: { ticketIds: ["{{ run.inputs.ticketId }}"], team: "{{ run.inputs.team }}", reason: "{{ steps.resumen.output.text }}" } },
          {
            id: "aviso", type: "tool_call", name: "Avisar", role: IT, tool: "room.post_message",
            args: { text: "Escalé {{ run.inputs.ticketId }} a {{ run.inputs.team }}." }
          }
        ]
      },
      parameters: { team: { label: "Equipo de escalado por defecto", type: "string" } }
    }
  ],
  sample: {
    type: "kb_article",
    title: "El correo pide la contraseña en bucle",
    author: ATENCION,
    message: "Dejé de ejemplo un artículo de ayuda armado con tickets resueltos. El triage diario prioriza con impacto × urgencia y los SLA se ajustan en los parámetros de la sala.",
    content: {
      audience: "interno", category: "acceso", problem: "El correo pide la contraseña en bucle",
      symptoms: ["El correo pide la contraseña todo el tiempo.", "El móvil deja de sincronizar después de cambiar la contraseña."],
      steps: ["Cerrá sesión en todos los dispositivos.", "Borrá la contraseña guardada del llavero.", "Volvé a entrar con la verificación en dos pasos."],
      relatedTickets: ["R-101", "R-103"], tags: ["acceso"], status: "draft",
      summaryMarkdown: "## El correo pide la contraseña en bucle\n\n1. Cerrá sesión en todos los dispositivos.\n2. Borrá la contraseña guardada del llavero.\n3. Volvé a entrar con la verificación en dos pasos."
    }
  }
});
