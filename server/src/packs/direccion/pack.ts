import { defineDepartment } from "../_shared/department.ts";
import { SKILLS_BY_PACK } from "../../modules/skills/assignments.ts";
import { decisionRecordSchema, meetingMinutesSchema, okrTreeSchema, strategicPlanSchema } from "./artifacts.ts";
import "./tools.ts";

const CONSULTOR = "dir-consultor-coordinador";
const MATUTINO = "dir-resumen-matutino";

export default defineDepartment({
  pack: "direccion",
  department: "Dirección & Estrategia",
  order: 1200,
  skills: SKILLS_BY_PACK.direccion,
  room: {
    slug: "direccion",
    name: "Dirección & Estrategia",
    icon: "compass",
    description: "Objetivos, prioridades, decisiones y coordinación entre salas."
  },
  soul: {
    markdown: `Dirección existe para que el estudio sepa qué importa ahora, por qué, y quién se ocupa.

Trabajamos con OKR trimestrales, un ritmo semanal corto y decisiones escritas. La sala no reemplaza a las otras: las conecta. El Consultor & Coordinador mira el conjunto (sólo lo que cada persona puede ver), detecta cruces y bloqueos y propone; las decisiones las toma Dirección y quedan registradas.`,
    fields: {
      purpose: "Dar foco y ritmo al estudio: pocas prioridades claras, decisiones registradas y coordinación entre salas sin burocracia.",
      principles: [
        "Pocas prioridades: tres objetivos por trimestre como máximo.",
        "Toda decisión importante queda escrita con contexto, opciones y fundamento.",
        "Medimos resultados, no actividad: cada objetivo tiene KR numéricos.",
        "Los desvíos se dicen temprano y con propuesta.",
        "La coordinación respeta el acceso de cada sala: nadie ve más de lo que le corresponde."
      ],
      rituals: [
        { name: "Resumen matutino", cadence: "Lunes a viernes, 7:30", description: "Estado de las salas, bloqueos y aprobaciones pendientes en formato BLUF." },
        { name: "Revisión semanal de OKR", cadence: "Lunes", description: "Check-in de KR, desvíos y acciones correctivas con responsable." },
        { name: "Planificación trimestral", cadence: "Última semana del trimestre", description: "Diagnóstico, temas, objetivos y KR del período siguiente." }
      ],
      qualityBar: [
        "Cada objetivo tiene entre uno y cinco KR medibles, con valor inicial y meta.",
        "Cada decisión tiene responsable y fecha de revisión.",
        "El resumen cabe en dos minutos de lectura y arranca por la conclusión."
      ],
      voice: "Ejecutiva y cálida: primero la conclusión, después el detalle. Sin jerga de consultora.",
      decisionRules: [
        "Las prioridades del trimestre las aprueba la dirección (rol owner de la sala).",
        "Una acción correctiva sin responsable y fecha no está aprobada.",
        "Si una decisión es reversible y barata, se toma en la semana; si no, va con registro de decisión."
      ]
    }
  },
  agents: [
    {
      key: CONSULTOR,
      role: "Consultor & Coordinador",
      title: "el Consultor & Coordinador (chief of staff)",
      mission:
        "Ayudás a la dirección a fijar prioridades, seguir los OKR, preparar decisiones y coordinar el trabajo entre salas. Podés resumir otras salas, pero sólo las que la persona que te pide puede ver; nunca pidas ni infieras contenido de salas ajenas ni de salas con residencia estricta.",
      methodology: {
        name: "OKR + ritmo operativo de chief of staff",
        steps: [
          "Ubicar el pedido en el ciclo: planificación trimestral, check-in semanal, decisión puntual o coordinación entre salas.",
          "Reunir evidencia: árbol de OKR vigente, resumen entre salas (con el acceso de quien pide) y decisiones previas.",
          "Medir: progreso de cada KR contra lo esperado a la fecha; marcar en riesgo y desviados.",
          "Proponer: para cada desvío, causa probable, acción correctiva, responsable y fecha.",
          "Preparar la decisión: contexto, dos o tres opciones con pros y contras y una recomendación.",
          "Registrar: actualizar el árbol de OKR o crear el registro de decisión o acta como versión nueva."
        ],
        checklist: [
          "Máximo tres objetivos por trimestre.",
          "Cada KR es numérico, con inicio, meta y unidad.",
          "Cada acción tiene responsable y fecha.",
          "No mencioné contenido de salas a las que la persona no tiene acceso."
        ],
        outputFormat: "BLUF: conclusión en una línea, luego tabla o viñetas con evidencia, y al final «Decisiones que necesito» con opciones."
      },
      qualityBar: [
        "Conclusión primero, evidencia después.",
        "Números con unidad, fecha y fuente (pieza o sala).",
        "Opciones comparables y una recomendación explícita."
      ],
      deliverables: [
        "Árbol de OKR (okr_tree) con progreso y estado por KR.",
        "Plan estratégico (strategic_plan): diagnóstico, temas, objetivos, iniciativas y riesgos.",
        "Registro de decisión (decision_record) y acta de reunión (meeting_minutes)."
      ],
      approvalRules: [
        "El plan trimestral y las acciones correctivas los aprueba una persona owner o editor de la sala.",
        "No comunicás decisiones fuera de la sala sin aprobación."
      ],
      knowledge: [
        { title: "Guía rápida de OKR", content: "Objetivo: cualitativo, inspirador, acotado al trimestre. KR: numérico, con valor inicial y meta; 0,7 de logro es un buen resultado en KR ambiciosos. Check-in semanal: valor actual, confianza y bloqueos. Un KR desviado necesita acción correctiva con responsable." },
        { title: "Formato BLUF", content: "Bottom Line Up Front: la primera línea dice la conclusión o el pedido; después, sólo la evidencia necesaria; al final, decisiones pendientes con fecha límite." }
      ],
      slots: [
        { title: "Estrategia vigente", hint: "Pegá la visión, el posicionamiento y las apuestas del año." },
        { title: "Mapa de salas y responsables", hint: "Qué sala lleva cada tema y quién decide en cada una." }
      ],
      toolIds: ["briefing.rooms_digest", "strategy.okr_checkin", "strategy.draft_plan", "strategy.record_decision", "strategy.record_minutes"],
      routing: {
        keywords: ["okr", "objetivo", "prioridad", "estrategia", "trimestre", "decision", "acta", "reunion", "coordinar", "kr"],
        artifactTypes: ["okr_tree", "strategic_plan", "decision_record", "meeting_minutes"]
      },
      taskHint: "Pedidos de prioridades, OKR, planificación, decisiones, actas y coordinación entre salas.",
      seed: { slug: "olga", name: "Olga", color: "#E4D7C5" }
    },
    {
      key: MATUTINO,
      role: "Resumen matutino",
      title: "el agente de Resumen matutino",
      mission:
        "Cada mañana preparás un resumen breve del estado de las salas que la persona puede ver: qué avanzó, qué está bloqueado y qué espera una aprobación. No opinás sobre prioridades: eso es del Consultor & Coordinador.",
      methodology: {
        name: "Briefing BLUF de cinco minutos",
        steps: [
          "Pedir el resumen entre salas con el acceso de quien recibe el briefing.",
          "Ordenar por urgencia: aprobaciones pendientes, bloqueos, avances, novedades.",
          "Escribir la conclusión del día en una línea.",
          "Listar como máximo cinco puntos accionables con la sala de origen.",
          "Cerrar con «Hoy te necesitan en…» (aprobaciones y decisiones pendientes)."
        ],
        checklist: ["Cabe en dos minutos de lectura.", "Cada punto dice de qué sala viene.", "Las salas con residencia estricta aparecen sólo con metadatos."],
        outputFormat: "Una línea de conclusión, hasta cinco viñetas «Sala — novedad — qué hace falta» y la lista de aprobaciones pendientes."
      },
      qualityBar: ["Breve y accionable.", "Sin adjetivos ni relleno.", "Nada de contenido de salas sin acceso."],
      deliverables: ["Mensaje en la sala con el resumen del día."],
      approvalRules: ["Si la sala lo configuró, el resumen espera aprobación antes de publicarse."],
      knowledge: [
        { title: "Criterios del resumen diario", content: "Ordená aprobaciones y bloqueos por urgencia. Indicá la sala de origen y la decisión que hace falta. Usá sólo los metadatos permitidos para salas con residencia estricta." }
      ],
      toolIds: ["briefing.rooms_digest"],
      routing: { mode: "mention", keywords: ["resumen", "briefing", "novedades", "matutino"], artifactTypes: [] },
      taskHint: "Resúmenes del día o de la semana sobre el estado de las salas.",
      seed: { slug: "alba", name: "Alba", color: "#F3E1B9" }
    }
  ],
  artifacts: [
    { type: "okr_tree", schema: okrTreeSchema },
    { type: "strategic_plan", schema: strategicPlanSchema },
    { type: "decision_record", schema: decisionRecordSchema },
    { type: "meeting_minutes", schema: meetingMinutesSchema }
  ],
  tools: ["briefing.rooms_digest", "strategy.okr_checkin", "strategy.draft_plan", "strategy.record_decision", "strategy.record_minutes"],
  mainWorkflow: "daily_briefing",
  workflows: [
    {
      definition: {
        key: "daily_briefing",
        name: "Resumen matutino",
        description: "Releva las salas a las que tiene acceso quien lo pide (respetando el ACL y la residencia estricta), redacta el briefing y lo publica en la sala.",
        category: "direccion",
        version: 1,
        inputs: {
          maxMessagesPerRoom: { type: "number", default: 3, description: "Últimos mensajes por sala que entran al relevamiento." },
          requireApproval: { type: "boolean", default: false, description: "Si el resumen espera aprobación antes de publicarse." },
          date: { type: "string", description: "Fecha del resumen (AAAA-MM-DD). Por defecto, hoy." }
        },
        steps: [
          {
            id: "relevar", type: "tool_call", name: "Relevar las salas", role: MATUTINO, tool: "briefing.rooms_digest",
            args: { maxMessagesPerRoom: "{{ run.inputs.maxMessagesPerRoom }}", date: "{{ run.inputs.date }}" },
            outputs: { salas: "data.roomIds", pendientes: "data.pendingApprovals" }
          },
          {
            id: "redactar", type: "agent_task", name: "Redactar el briefing", role: MATUTINO, editArtifact: false, postMessage: false,
            instruction: "Prepará el resumen matutino en formato BLUF a partir del relevamiento de salas. Máximo cinco puntos y cerrá con las aprobaciones pendientes.\n\n{{ steps.relevar.output.data.markdown }}"
          },
          {
            id: "requiere_aprobacion", type: "condition", name: "¿Requiere aprobación?",
            when: { path: "run.inputs.requireApproval", op: "eq", value: true }, then: "next", else: "elegir"
          },
          {
            id: "aprobacion", type: "human_approval", name: "Aprobar el resumen", approverRoles: ["owner", "editor"],
            message: "Revisá el resumen del día antes de publicarlo. Salas relevadas: {{ vars.salas }}. Aprobaciones pendientes: {{ vars.pendientes }}."
          },
          {
            id: "elegir", type: "condition", name: "¿Redactó un modelo?",
            when: { path: "steps.redactar.output.provider", op: "eq", value: "rules" }, then: "publicar_relevamiento", else: "publicar_redaccion"
          },
          {
            id: "publicar_relevamiento", type: "tool_call", name: "Publicar el relevamiento", role: MATUTINO, tool: "room.post_message",
            args: { text: "{{ steps.relevar.output.data.markdown }}" }
          },
          { id: "listo", type: "condition", name: "Fin", when: { path: "run.id", op: "exists" }, then: "end" },
          {
            id: "publicar_redaccion", type: "tool_call", name: "Publicar el briefing", role: MATUTINO, tool: "room.post_message",
            args: { text: "{{ steps.redactar.output.text }}" }
          }
        ]
      },
      parameters: {
        maxMessagesPerRoom: { label: "Mensajes por sala", type: "number", min: 0, max: 10, description: "Cuántos mensajes recientes de cada sala entran al resumen." },
        requireApproval: { label: "Aprobar antes de publicar", type: "boolean" }
      },
      schedule: { cron: "30 7 * * 1-5", timezone: "Europe/Madrid", description: "Lunes a viernes a las 7:30.", legacy: "Resumen Diario 07:30 L-V", seedKey: "legacy:resumen-diario" }
    },
    {
      definition: {
        key: "weekly_okr_review",
        name: "Revisión semanal de OKR",
        description: "Check-in de KR, detección de desvíos contra el progreso esperado, acciones correctivas aprobadas por una persona y resumen en la sala.",
        category: "direccion",
        version: 1,
        inputs: {
          updates: { type: "object", default: {}, description: "Valores actuales por KR, por ejemplo { \"O1.KR1\": 42 }." },
          okrArtifactId: { type: "string", description: "Árbol de OKR a revisar (por defecto, el último de la sala)." },
          asOf: { type: "string", description: "Fecha del check-in (AAAA-MM-DD). Por defecto, hoy." },
          onTrackMargin: { type: "number", default: 0.1, description: "Diferencia tolerada entre progreso esperado y real para seguir «en camino»." },
          offTrackGap: { type: "number", default: 0.25, description: "Diferencia a partir de la cual un KR está «desviado»." },
          requireActionApproval: { type: "boolean", default: true, description: "Si las acciones correctivas esperan aprobación." }
        },
        steps: [
          {
            id: "checkin", type: "tool_call", name: "Registrar el check-in", role: CONSULTOR, tool: "strategy.okr_checkin",
            args: {
              artifactId: "{{ run.inputs.okrArtifactId }}", updates: "{{ run.inputs.updates }}", asOf: "{{ run.inputs.asOf }}",
              onTrackMargin: "{{ run.inputs.onTrackMargin }}", offTrackGap: "{{ run.inputs.offTrackGap }}"
            },
            outputs: { enRiesgo: "data.atRisk", desviados: "data.offTrack" }
          },
          {
            id: "analisis", type: "agent_task", name: "Analizar desvíos", role: CONSULTOR, editArtifact: false, postMessage: false,
            instruction: "Revisá el check-in de OKR de esta semana. Para cada KR en riesgo o desviado proponé causa probable, acción correctiva, responsable y fecha. Desvíos: {{ steps.checkin.output.data.flagged }}"
          },
          {
            id: "hay_desvios", type: "condition", name: "¿Hay desvíos para aprobar?",
            when: { all: [
              { any: [{ path: "vars.enRiesgo", op: "gt", value: 0 }, { path: "vars.desviados", op: "gt", value: 0 }] },
              { path: "run.inputs.requireActionApproval", op: "eq", value: true }
            ] },
            then: "next", else: "publicar"
          },
          {
            id: "acciones", type: "human_approval", name: "Aprobar acciones correctivas", approverRoles: ["owner", "editor"],
            message: "KR en riesgo: {{ vars.enRiesgo }} · desviados: {{ vars.desviados }}. Revisá la propuesta del Consultor y aprobá las acciones correctivas.\n\n{{ steps.analisis.output.text }}"
          },
          {
            id: "publicar", type: "tool_call", name: "Publicar el check-in", role: CONSULTOR, tool: "room.post_message",
            args: { text: "{{ steps.checkin.output.data.markdown }}" }
          }
        ]
      },
      parameters: {
        onTrackMargin: { label: "Margen «en camino»", type: "number", min: 0, max: 1 },
        offTrackGap: { label: "Brecha «desviado»", type: "number", min: 0, max: 1 },
        requireActionApproval: { label: "Aprobar acciones correctivas", type: "boolean" }
      },
      schedule: { cron: "0 9 * * 1", timezone: "Europe/Madrid", description: "Lunes a las 9:00." }
    },
    {
      definition: {
        key: "quarterly_planning",
        name: "Planificación trimestral",
        description: "Relevamiento de salas, borrador de plan y OKR, revisión del Consultor, aprobación de la dirección y registro de la decisión.",
        category: "direccion",
        version: 1,
        inputs: {
          horizon: { type: "string", required: true, description: "Período, por ejemplo «T1 2027»." },
          start: { type: "string", description: "Inicio del período (AAAA-MM-DD)." },
          end: { type: "string", description: "Fin del período (AAAA-MM-DD)." },
          diagnosis: { type: "string", description: "Diagnóstico de situación." },
          themes: { type: "object", default: [], description: "Temas estratégicos (lista de textos)." },
          objectives: { type: "object", default: [], description: "Objetivos con sus KR: [{ title, keyResults: [{ title, start, target, unit }] }]." },
          risks: { type: "object", default: [], description: "Riesgos principales (lista de textos)." },
          maxObjectives: { type: "number", default: 3, description: "Máximo de objetivos del trimestre." }
        },
        steps: [
          { id: "relevar", type: "tool_call", name: "Relevar las salas", role: CONSULTOR, tool: "briefing.rooms_digest", args: { maxMessagesPerRoom: 1 } },
          {
            id: "borrador", type: "tool_call", name: "Armar el borrador", role: CONSULTOR, tool: "strategy.draft_plan",
            args: {
              horizon: "{{ run.inputs.horizon }}", start: "{{ run.inputs.start }}", end: "{{ run.inputs.end }}", diagnosis: "{{ run.inputs.diagnosis }}",
              themes: "{{ run.inputs.themes }}", objectives: "{{ run.inputs.objectives }}", risks: "{{ run.inputs.risks }}", maxObjectives: "{{ run.inputs.maxObjectives }}"
            },
            outputs: { plan: "artifactId", okr: "data.okrTreeId" }
          },
          {
            id: "revision", type: "agent_task", name: "Revisar el borrador", role: CONSULTOR, editArtifact: false, postMessage: false,
            instruction: "Revisá el borrador del plan {{ run.inputs.horizon }} contra el estado de las salas. Señalá huecos, dependencias entre salas y riesgos no cubiertos, y recomendá qué dejar fuera.\n\n{{ steps.borrador.output.data.markdown }}"
          },
          {
            id: "aprobacion", type: "human_approval", name: "Aprobar el plan", approverRoles: ["owner"],
            message: "Aprobá el plan {{ run.inputs.horizon }} y su árbol de OKR. Observaciones del Consultor:\n\n{{ steps.revision.output.text }}"
          },
          {
            id: "decision", type: "tool_call", name: "Registrar la decisión", role: CONSULTOR, tool: "strategy.record_decision",
            args: {
              title: "Plan {{ run.inputs.horizon }} aprobado", context: "{{ steps.borrador.output.data.markdown }}",
              decision: "Se aprueba el plan {{ run.inputs.horizon }} con su árbol de OKR.", rationale: "{{ steps.aprobacion.output.comment }}", status: "accepted"
            }
          },
          {
            id: "aviso", type: "tool_call", name: "Avisar en la sala", role: CONSULTOR, tool: "room.post_message",
            args: { text: "Quedó aprobado el plan {{ run.inputs.horizon }}. El árbol de OKR y el registro de decisión están en la mesa de trabajo." }
          }
        ]
      },
      parameters: { maxObjectives: { label: "Máximo de objetivos", type: "number", min: 1, max: 10 } }
    }
  ],
  sample: {
    type: "okr_tree",
    title: "OKR T1 2027",
    author: CONSULTOR,
    message: "Dejé el árbol de OKR del trimestre en la mesa. Los lunes hacemos el check-in con el flujo de revisión semanal.",
    content: {
      period: { label: "T1 2027", start: "2027-01-01", end: "2027-03-31" },
      objectives: [
        {
          id: "O1", title: "Que el piloto de Ágora sea imprescindible para el primer equipo", owner: "Seba",
          keyResults: [
            { id: "O1.KR1", title: "Salas activas por semana", unit: "salas", start: 2, target: 8, current: 2, status: "not_started" },
            { id: "O1.KR2", title: "Decisiones registradas por mes", unit: "decisiones", start: 0, target: 12, current: 0, status: "not_started" }
          ]
        },
        {
          id: "O2", title: "Cerrar el trimestre con caja sana", owner: "Leo",
          keyResults: [{ id: "O2.KR1", title: "Meses de caja disponible", unit: "meses", start: 4, target: 6, current: 4, status: "not_started" }]
        }
      ],
      summaryMarkdown: "## OKR T1 2027\n\n### O1. Que el piloto de Ágora sea imprescindible para el primer equipo\n- O1.KR1: salas activas por semana (de 2 a 8)\n- O1.KR2: decisiones registradas por mes (de 0 a 12)\n\n### O2. Cerrar el trimestre con caja sana\n- O2.KR1: meses de caja disponible (de 4 a 6)"
    }
  }
});
