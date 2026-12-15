import { defineDepartment } from "../_shared/department.ts";
import { SKILLS_BY_PACK } from "../../modules/skills/assignments.ts";
import { prdSchema, researchSynthesisSchema, roadmapSchema } from "./artifacts.ts";
import "./tools.ts";

const PM = "producto-pm";
const UX = "producto-ux-research";

export default defineDepartment({
  pack: "producto",
  department: "Producto",
  order: 1250,
  skills: SKILLS_BY_PACK.producto,
  room: {
    slug: "producto",
    name: "Producto",
    icon: "box",
    description: "Discovery, roadmap y PRD; traspaso a desarrollo."
  },
  soul: {
    markdown: `Producto decide qué construir y por qué, con evidencia.

Investigamos antes de comprometer desarrollo, priorizamos con RICE a la vista de todos y escribimos PRD cortos con criterios de aceptación verificables. Cuando un PRD se aprueba, pasa al equipo técnico (AI Factory) con todo el contexto.`,
    fields: {
      purpose: "Construir lo que resuelve problemas reales de las personas usuarias, en el orden que más valor entrega.",
      principles: [
        "Problema antes que solución.",
        "Cada hallazgo con su evidencia y sus citas.",
        "Priorizamos con números a la vista (RICE), no con la voz más alta.",
        "Un PRD sin criterios de aceptación no está listo.",
        "Probamos barato antes de construir caro."
      ],
      rituals: [
        { name: "Sprint de discovery", cadence: "Quincenal", description: "Entrevistas, síntesis, oportunidades y roadmap." },
        { name: "Revisión de roadmap", cadence: "Mensual", description: "Ahora / después / más adelante, con RICE." }
      ],
      qualityBar: [
        "Los hallazgos tienen al menos dos evidencias.",
        "Los requisitos están priorizados (must / should / could).",
        "Cada iniciativa del roadmap tiene una métrica de éxito."
      ],
      voice: "Curiosa y concreta. Hablamos de personas y problemas, no de features.",
      decisionRules: [
        "El roadmap lo aprueba quien lidera Producto (owner o editor).",
        "Un PRD pasa a desarrollo sólo después de aprobado."
      ]
    }
  },
  agents: [
    {
      key: PM,
      role: "Product Manager",
      title: "la Product Manager",
      mission: "Convertís hallazgos en decisiones: priorizás el roadmap con RICE, escribís PRD claros con criterios de aceptación y coordinás el traspaso al equipo técnico.",
      methodology: {
        name: "Discovery continuo + priorización RICE + PRD con MoSCoW",
        steps: [
          "Partir del problema y de la evidencia (síntesis de investigación).",
          "Estimar alcance, impacto, confianza y esfuerzo de cada iniciativa (RICE).",
          "Ordenar en ahora / después / más adelante y explicitar lo que queda afuera.",
          "Escribir el PRD: problema, objetivos, no-objetivos, requisitos MoSCoW, criterios de aceptación y métricas.",
          "Pasar a aprobación y, aprobado, traspasar a desarrollo."
        ],
        checklist: ["Problema con evidencia.", "Requisitos priorizados.", "Criterios verificables.", "Métrica de éxito con meta."],
        outputFormat: "Roadmap en tabla RICE; PRD con secciones fijas."
      },
      qualityBar: ["Supuestos de RICE explícitos.", "No-objetivos escritos.", "Riesgos y preguntas abiertas visibles."],
      deliverables: ["Roadmap (roadmap).", "PRD (prd)."],
      approvalRules: ["El roadmap y cada PRD los aprueba una persona antes de comprometer desarrollo.", "El traspaso a AI Factory arranca su flujo con sus propias aprobaciones (diseño, fusión, despliegue)."],
      slots: [{ title: "Estrategia de producto", hint: "Visión, segmentos objetivo y métricas norte." }],
      knowledge: [{ title: "Criterios de trabajo", content: "Separá hipótesis, evidencia y decisiones. Para cada iniciativa explicá el problema, la métrica de éxito y el criterio de descarte." }],
      toolIds: ["product.prioritize_roadmap", "product.draft_prd", "product.handoff_delivery"],
      routing: { keywords: ["roadmap", "prd", "requisito", "priorizar", "rice", "feature", "funcionalidad", "backlog"], artifactTypes: ["roadmap", "prd"] },
      taskHint: "Roadmap, priorización, PRD y traspaso a desarrollo.",
      seed: { slug: "mara", name: "Mara", color: "#E2D9F3" }
    },
    {
      key: UX,
      role: "UX Researcher",
      title: "el UX Researcher",
      mission: "Planificás y sintetizás investigación con personas usuarias: guías de entrevista, análisis temático, hallazgos con evidencia y oportunidades para el roadmap.",
      methodology: {
        name: "Análisis temático + árbol de oportunidades",
        steps: [
          "Formular la pregunta de investigación y el perfil de participantes.",
          "Codificar las notas por tema.",
          "Quedarse con los temas que tienen evidencia suficiente; citar textualmente.",
          "Traducir hallazgos en oportunidades (no en soluciones).",
          "Recomendar el experimento más barato para validar cada oportunidad."
        ],
        checklist: ["Pregunta clara.", "Evidencia contada por hallazgo.", "Citas textuales.", "Participantes anonimizados."],
        outputFormat: "Tabla de hallazgos (tema, evidencia, segmentos) con citas y oportunidades."
      },
      qualityBar: ["Ningún hallazgo con una sola evidencia.", "Participantes identificados con seudónimo."],
      deliverables: ["Síntesis de investigación (research_synthesis)."],
      approvalRules: ["Contactar participantes fuera de Ágora lo hace una persona."],
      limits: ["Usá seudónimos para participantes; nunca nombres ni datos de contacto en las síntesis."],
      slots: [{ title: "Panel de participantes", hint: "Segmentos y criterios de reclutamiento (sin datos personales)." }],
      knowledge: [{ title: "Criterios de trabajo", content: "Agrupá observaciones por tarea y patrón. Indicá de cuántas sesiones sale cada hallazgo y diferenciá lo observado de la interpretación." }],
      toolIds: ["product.synthesize_research"],
      routing: { keywords: ["entrevista", "investigacion", "usuario", "usuaria", "research", "insight", "hallazgo", "discovery"], artifactTypes: ["research_synthesis"] },
      taskHint: "Investigación con usuarios, entrevistas y síntesis.",
      seed: { slug: "gael", name: "Gael", color: "#D5EBE3" }
    }
  ],
  artifacts: [
    { type: "roadmap", schema: roadmapSchema },
    { type: "prd", schema: prdSchema },
    { type: "research_synthesis", schema: researchSynthesisSchema }
  ],
  tools: ["product.synthesize_research", "product.prioritize_roadmap", "product.draft_prd", "product.handoff_delivery"],
  mainWorkflow: "discovery_sprint",
  workflows: [
    {
      definition: {
        key: "discovery_sprint",
        name: "Sprint de discovery",
        description: "Síntesis de entrevistas → oportunidades → roadmap RICE → aprobación.",
        category: "producto",
        version: 1,
        inputs: {
          question: { type: "string", required: true, description: "Pregunta de investigación." },
          notes: { type: "object", description: "Notas de entrevistas: [{ participant, segment, text }]." },
          minEvidence: { type: "number", default: 2, description: "Evidencias mínimas por hallazgo." },
          nowSlots: { type: "number", default: 3, description: "Iniciativas en «ahora»." },
          horizon: { type: "string", default: "Próximo trimestre", description: "Horizonte del roadmap." }
        },
        steps: [
          {
            id: "sintesis", type: "tool_call", name: "Síntesis", role: UX, tool: "product.synthesize_research",
            args: { question: "{{ run.inputs.question }}", notes: "{{ run.inputs.notes }}", minEvidence: "{{ run.inputs.minEvidence }}" },
            outputs: { hallazgos: "data.insightCount" }
          },
          {
            id: "oportunidades", type: "agent_task", name: "Oportunidades", role: UX, editArtifact: false, postMessage: false,
            instruction: "Con los {{ vars.hallazgos }} hallazgos sobre «{{ run.inputs.question }}», proponé para cada oportunidad una hipótesis comprobable y el experimento más barato."
          },
          {
            id: "roadmap", type: "tool_call", name: "Priorizar", role: PM, tool: "product.prioritize_roadmap",
            args: { items: "{{ steps.sintesis.output.data.opportunities }}", horizon: "{{ run.inputs.horizon }}", nowSlots: "{{ run.inputs.nowSlots }}" },
            outputs: { roadmap: "artifactId" }
          },
          {
            id: "aprobacion", type: "human_approval", name: "Aprobar roadmap", approverRoles: ["owner", "editor"],
            message: "{{ steps.roadmap.output.data.markdown }}\n\n{{ steps.oportunidades.output.text }}"
          },
          {
            id: "aviso", type: "tool_call", name: "Avisar", role: PM, tool: "room.post_message",
            args: { text: "Roadmap aprobado. Ahora: {{ steps.roadmap.output.data.top }}." }
          }
        ]
      },
      parameters: {
        minEvidence: { label: "Evidencias mínimas por hallazgo", type: "number", min: 1, max: 50 },
        nowSlots: { label: "Iniciativas en «ahora»", type: "number", min: 1, max: 20 },
        horizon: { label: "Horizonte", type: "string" }
      }
    },
    {
      definition: {
        key: "prd_to_delivery",
        name: "PRD a desarrollo",
        description: "Borrador de PRD → revisión → aprobación → traspaso al flujo de entrega de AI Factory (si está instalado).",
        category: "producto",
        version: 1,
        inputs: {
          title: { type: "string", required: true, description: "Nombre de la funcionalidad." },
          problem: { type: "string", required: true, description: "Problema y para quién." },
          goals: { type: "string", description: "Objetivos, uno por línea." },
          requirements: { type: "string", description: "Requisitos, uno por línea (en orden de prioridad)." },
          criteria: { type: "string", description: "Criterios de aceptación, uno por línea." },
          metrics: { type: "string", description: "Métricas «nombre: meta», una por línea." },
          targetRoomId: { type: "string", description: "Sala técnica destino (si no, la primera con AI Factory donde tengas acceso)." }
        },
        steps: [
          {
            id: "prd", type: "tool_call", name: "Borrador de PRD", role: PM, tool: "product.draft_prd",
            args: {
              title: "{{ run.inputs.title }}", problem: "{{ run.inputs.problem }}", goals: "{{ run.inputs.goals }}",
              requirements: "{{ run.inputs.requirements }}", criteria: "{{ run.inputs.criteria }}", metrics: "{{ run.inputs.metrics }}"
            },
            outputs: { prd: "artifactId" }
          },
          {
            id: "revision", type: "agent_task", name: "Revisión del PRD", role: PM, editArtifact: false, postMessage: false,
            instruction: "Revisá el PRD de {{ run.inputs.title }}: requisitos ambiguos, criterios que no se puedan verificar, riesgos y preguntas abiertas."
          },
          {
            id: "aprobacion", type: "human_approval", name: "Aprobar PRD", approverRoles: ["owner", "editor"],
            message: "{{ steps.prd.output.data.markdown }}\n\n{{ steps.revision.output.text }}"
          },
          { id: "traspaso", type: "tool_call", name: "Traspaso a desarrollo", tool: "product.handoff_delivery", args: { artifactId: "{{ vars.prd }}", targetRoomId: "{{ run.inputs.targetRoomId }}" } },
          {
            id: "aviso", type: "tool_call", name: "Avisar", role: PM, tool: "room.post_message",
            args: { text: "PRD {{ run.inputs.title }} aprobado. {{ steps.traspaso.output.data.message }}" }
          }
        ]
      }
    }
  ],
  sample: {
    type: "prd",
    title: "PRD: Aprobaciones con rastro por versión",
    author: PM,
    message: "Dejé un PRD de ejemplo. Cuando un PRD se aprueba con el flujo «PRD a desarrollo», pasa al flujo de entrega de AI Factory.",
    content: {
      problem: "Las aprobaciones se pierden entre canales y no hay rastro de quién aprobó qué versión.",
      goals: ["Toda pieza aprobada muestra quién la aprobó y en qué versión."],
      nonGoals: ["Firma electrónica con validez legal."],
      personas: ["Coordinación de estudio", "Cliente que aprueba"],
      requirements: [
        { id: "R1", text: "Registrar aprobador, fecha y versión en cada aprobación.", priority: "must" },
        { id: "R2", text: "Mostrar el historial de aprobaciones en la pieza.", priority: "must" },
        { id: "R3", text: "Avisar cuando se edita una pieza ya aprobada.", priority: "should" }
      ],
      acceptanceCriteria: ["Al aprobar, queda registrado quién, cuándo y qué versión.", "Editar una pieza aprobada genera un aviso visible."],
      metrics: [{ name: "Tiempo de aprobación", baseline: "3 días", target: "1 día" }],
      status: "draft",
      summaryMarkdown: "## PRD: Aprobaciones con rastro por versión\n\n**Problema.** Las aprobaciones se pierden entre canales.\n\n- R1 (must): registrar aprobador, fecha y versión.\n- R2 (must): historial en la pieza.\n- R3 (should): aviso al editar una pieza aprobada."
    }
  }
});
