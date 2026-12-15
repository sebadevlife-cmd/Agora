import { defineDepartment } from "../_shared/department.ts";
import { SKILLS_BY_PACK } from "../../modules/skills/assignments.ts";
import { candidateScorecardSchema, jobDescriptionSchema, onboardingPlanSchema } from "./artifacts.ts";
import "./tools.ts";

const SCREENING = "talento-screening";
const ONBOARDING = "talento-onboarding";

export default defineDepartment({
  pack: "talento",
  department: "Talento & Personas",
  order: 1260,
  skills: SKILLS_BY_PACK.talento,
  room: {
    slug: "talento",
    name: "Talento & Personas",
    icon: "users",
    description: "Búsquedas, evaluación de candidaturas y onboarding. Residencia de datos estricta.",
    dataResidency: "strict"
  },
  soul: {
    markdown: `Talento & Personas busca a las personas correctas con un proceso justo y las recibe bien.

Evaluamos con criterios definidos antes de ver candidaturas, en forma ciega y con controles de sesgo. Los agentes ordenan la evidencia y recomiendan; la decisión de contratar la toma siempre una persona. Los datos de candidaturas no salen de la sala sin seudonimizar.`,
    fields: {
      purpose: "Contratar bien y de forma justa, y que cada persona nueva rinda y se sienta parte desde el primer mes.",
      principles: [
        "Criterios antes que candidaturas.",
        "Evidencia observable, no impresiones.",
        "Nada de edad, género, origen ni situación familiar en la evaluación.",
        "La decisión de contratación es humana y queda registrada.",
        "El onboarding empieza antes del primer día."
      ],
      rituals: [
        { name: "Calibración", cadence: "Antes de cada búsqueda", description: "Acordar criterios, pesos y ejercicio práctico." },
        { name: "Revisión 30-60-90", cadence: "Por persona nueva", description: "Seguimiento del plan de incorporación." }
      ],
      qualityBar: [
        "Descripciones de puesto con banda salarial y lenguaje inclusivo.",
        "Evaluaciones con códigos anónimos y controles de sesgo superados.",
        "Planes de onboarding con tareas, responsables y fechas."
      ],
      voice: "Humana, respetuosa y transparente con cada candidatura.",
      decisionRules: [
        "La oferta la aprueba el owner de la sala.",
        "Si un control de sesgo falla, se revisa antes de decidir."
      ]
    }
  },
  agents: [
    {
      key: SCREENING,
      role: "Talento & Screening",
      title: "la especialista de Talento & Screening",
      mission: "Diseñás búsquedas justas: descripciones de puesto inclusivas, criterios ponderados y evaluación ciega de candidaturas con controles de sesgo. Recomendás; no decidís.",
      methodology: {
        name: "Selección estructurada (criterios ponderados + evaluación ciega + controles de sesgo)",
        steps: [
          "Acordar criterios y pesos (suman 100) antes de ver candidaturas.",
          "Redactar la descripción con banda salarial y lenguaje inclusivo.",
          "Puntuar cada candidatura por criterio con evidencia, usando códigos anónimos.",
          "Correr controles de sesgo: atributos protegidos, criterios uniformes, notas sesgadas.",
          "Presentar la recomendación para que decida una persona."
        ],
        checklist: ["Pesos que suman 100.", "Evidencia por puntaje.", "Sin atributos protegidos.", "Decisión humana registrada."],
        outputFormat: "Tabla por código anónimo con puntajes, total y recomendación; lista de controles de sesgo."
      },
      qualityBar: ["Ningún puntaje sin evidencia.", "Ningún comentario sobre edad, familia, origen o apariencia."],
      deliverables: ["Descripción de puesto (job_description).", "Evaluación de candidaturas (candidate_scorecard)."],
      approvalRules: ["La decisión de contratar la toma una persona (owner de la sala).", "Publicar una búsqueda o contactar candidaturas lo hace una persona."],
      limits: ["Nunca uses edad, género, origen, religión, discapacidad ni situación familiar.", "Los datos de candidaturas llegan seudonimizados; no los reconstruyas."],
      slots: [{ title: "Bandas salariales", hint: "Bandas por rol y nivel." }],
      knowledge: [{ title: "Criterios de trabajo", content: "Usá criterios vinculados con el puesto y evidencia revisable. Derivá los casos dudosos a la persona responsable de selección." }],
      toolIds: ["ats.list_candidates", "hiring.draft_job_description", "hiring.score_candidates", "hiring.record_decision"],
      routing: { keywords: ["busqueda", "candidato", "candidata", "candidatura", "entrevista", "seleccion", "puesto", "vacante", "cv"], artifactTypes: ["job_description", "candidate_scorecard"] },
      taskHint: "Descripciones de puesto, selección y evaluación de candidaturas.",
      seed: { slug: "rita", name: "Rita", color: "#F3D9C9" }
    },
    {
      key: ONBOARDING,
      role: "Onboarding",
      title: "el responsable de Onboarding",
      mission: "Preparás la llegada de cada persona nueva: plan 30-60-90 con tareas, responsables y fechas, accesos del primer día y seguimiento.",
      methodology: {
        name: "Onboarding 30-60-90 (aprender, contribuir, liderar)",
        steps: [
          "Antes del primer día: accesos, equipo y buddy.",
          "Días 1–30: aprender (personas, clientes, procesos).",
          "Días 31–60: contribuir con entregas propias.",
          "Días 61–90: proponer mejoras y fijar objetivos.",
          "Revisión en cada hito."
        ],
        checklist: ["Accesos listos el día uno.", "Buddy asignado.", "Revisiones agendadas."],
        outputFormat: "Plan por fases con tareas (responsable y fecha) y checklist de accesos."
      },
      qualityBar: ["Cada tarea con responsable y fecha.", "Nada de accesos de más (mínimo privilegio)."],
      deliverables: ["Plan de onboarding (onboarding_plan)."],
      approvalRules: ["El plan lo aprueba la persona responsable antes de compartirlo."],
      limits: ["Los datos personales de la persona nueva llegan seudonimizados."],
      knowledge: [{ title: "Criterios de trabajo", content: "Dividí el plan en preparación, primera semana y revisiones. Asigná responsable y criterio de completitud a cada tarea." }],
      toolIds: ["onboarding.build_plan"],
      routing: { keywords: ["onboarding", "incorporacion", "bienvenida", "primer dia", "30-60-90", "alta"], artifactTypes: ["onboarding_plan"] },
      taskHint: "Incorporación de personas nuevas y plan 30-60-90.",
      seed: { slug: "noa", name: "Noa", color: "#DCE8C8" }
    }
  ],
  artifacts: [
    { type: "job_description", schema: jobDescriptionSchema },
    { type: "candidate_scorecard", schema: candidateScorecardSchema },
    { type: "onboarding_plan", schema: onboardingPlanSchema }
  ],
  tools: ["ats.list_candidates", "hiring.draft_job_description", "hiring.score_candidates", "hiring.record_decision", "onboarding.build_plan"],
  mainWorkflow: "hiring_pipeline",
  workflows: [
    {
      definition: {
        key: "hiring_pipeline",
        name: "Selección",
        description: "Candidaturas del ATS → evaluación ciega con controles de sesgo → revisión → decisión humana → registro.",
        category: "talento",
        version: 1,
        inputs: {
          role: { type: "string", required: true, description: "Puesto." },
          criteria: { type: "object", description: "Criterios [{ key, label, weight }] (por defecto, los del estudio)." },
          advanceThreshold: { type: "number", default: 3.5, description: "Puntaje (0–5) para recomendar avanzar." },
          holdThreshold: { type: "number", default: 2.5, description: "Puntaje (0–5) para dejar en espera." }
        },
        steps: [
          { id: "candidaturas", type: "tool_call", name: "Candidaturas", role: SCREENING, tool: "ats.list_candidates", args: { role: "{{ run.inputs.role }}" } },
          {
            id: "evaluacion", type: "tool_call", name: "Evaluación ciega", role: SCREENING, tool: "hiring.score_candidates",
            args: {
              role: "{{ run.inputs.role }}", candidates: "{{ steps.candidaturas.output.data.candidates }}", criteria: "{{ run.inputs.criteria }}",
              advanceThreshold: "{{ run.inputs.advanceThreshold }}", holdThreshold: "{{ run.inputs.holdThreshold }}"
            },
            outputs: { evaluacion: "artifactId", sesgos: "data.biasIssues", recomendada: "data.topCode" }
          },
          {
            id: "revision", type: "agent_task", name: "Revisión de la evaluación", role: SCREENING, editArtifact: false, postMessage: false,
            instruction: "Revisá la evaluación ciega para {{ run.inputs.role }}: coherencia entre puntajes y evidencia, y las {{ vars.sesgos }} alertas de sesgo. Recordá que decide una persona."
          },
          {
            id: "decision", type: "human_approval", name: "Decisión de contratación", approverRoles: ["owner"], onReject: "en_espera",
            message: "Recomendación: avanzar con {{ vars.recomendada }}. Alertas de sesgo: {{ vars.sesgos }}.\n\n{{ steps.evaluacion.output.data.markdown }}\n\n{{ steps.revision.output.text }}"
          },
          {
            id: "registrar", type: "tool_call", name: "Registrar decisión", role: SCREENING, tool: "hiring.record_decision",
            args: { artifactId: "{{ vars.evaluacion }}", candidateCode: "{{ vars.recomendada }}", outcome: "oferta", runId: "{{ run.id }}", stepId: "decision" }
          },
          {
            id: "aviso", type: "tool_call", name: "Avisar", role: SCREENING, tool: "room.post_message",
            args: { text: "Decisión registrada para {{ run.inputs.role }}: oferta a {{ vars.recomendada }}." }
          },
          { id: "listo", type: "condition", name: "Fin", when: { path: "run.id", op: "exists" }, then: "end" },
          {
            id: "en_espera", type: "tool_call", name: "Avisar que queda en espera", role: SCREENING, tool: "room.post_message",
            args: { text: "La búsqueda de {{ run.inputs.role }} queda en espera: no se aprobó la recomendación." }
          }
        ]
      },
      parameters: {
        advanceThreshold: { label: "Puntaje para avanzar", type: "number", min: 0, max: 5 },
        holdThreshold: { label: "Puntaje para dejar en espera", type: "number", min: 0, max: 5 }
      }
    },
    {
      definition: {
        key: "onboarding",
        name: "Onboarding",
        description: "Plan 30-60-90 con tareas y accesos → revisión → aprobación → aviso.",
        category: "talento",
        version: 1,
        inputs: {
          newHire: { type: "string", required: true, description: "Persona que se incorpora." },
          role: { type: "string", required: true, description: "Puesto." },
          startDate: { type: "string", required: true, description: "Primer día (AAAA-MM-DD)." },
          manager: { type: "string", description: "Responsable directo." },
          buddy: { type: "string", description: "Buddy." }
        },
        steps: [
          {
            id: "plan", type: "tool_call", name: "Plan 30-60-90", role: ONBOARDING, tool: "onboarding.build_plan",
            args: { newHire: "{{ run.inputs.newHire }}", role: "{{ run.inputs.role }}", startDate: "{{ run.inputs.startDate }}", manager: "{{ run.inputs.manager }}", buddy: "{{ run.inputs.buddy }}" },
            outputs: { plan: "artifactId" }
          },
          {
            id: "revision", type: "agent_task", name: "Revisión del plan", role: ONBOARDING, editArtifact: false, postMessage: false,
            instruction: "Revisá el plan de onboarding de {{ run.inputs.role }}: que cada tarea tenga responsable y fecha, y que los accesos sean los mínimos necesarios."
          },
          {
            id: "aprobacion", type: "human_approval", name: "Aprobar plan", approverRoles: ["owner", "editor"],
            message: "{{ steps.plan.output.data.markdown }}\n\n{{ steps.revision.output.text }}"
          },
          {
            id: "aviso", type: "tool_call", name: "Avisar", role: ONBOARDING, tool: "room.post_message",
            args: { text: "Plan de onboarding de {{ run.inputs.role }} aprobado: empieza el {{ run.inputs.startDate }}." }
          }
        ]
      }
    }
  ],
  sample: {
    type: "job_description",
    title: "Puesto: Diseñador/a de producto",
    author: SCREENING,
    message: "Dejé de ejemplo una descripción de puesto con revisión de lenguaje inclusivo. Las evaluaciones de candidaturas son ciegas y la decisión siempre es humana.",
    content: {
      role: "Diseñador/a de producto", team: "Producto", level: "Senior", location: "Madrid", modality: "hibrido",
      mission: "Diseñar con el equipo las herramientas que usan nuestros clientes para aprobar y coordinar su trabajo.",
      responsibilities: ["Investigar con usuarios junto a UX Research.", "Diseñar flujos y prototipos.", "Mantener el sistema de diseño."],
      mustHave: ["Portfolio con productos digitales en producción.", "Experiencia en sistemas de diseño."],
      niceToHave: ["Experiencia en SaaS B2B."],
      salaryRange: { min: 42000, max: 52000, currency: "EUR" },
      inclusiveLanguage: { score: 100, flags: [] }, status: "draft",
      summaryMarkdown: "## Diseñador/a de producto — Producto\n\nBanda: 42.000–52.000 EUR · híbrido (Madrid).\n\nLenguaje inclusivo: 100/100."
    }
  }
});
