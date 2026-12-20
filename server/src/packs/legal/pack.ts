import { defineDepartment } from "../_shared/department.ts";
import { SKILLS_BY_PACK } from "../../modules/skills/assignments.ts";
import { caseFileSchema, complianceChecklistSchema, dpiaSchema, legalReviewSchema } from "./artifacts.ts";
import "./tools.ts";

const CONTRATOS = "legal-contratos";
const FISCAL = "legal-fiscal-compliance";
const RGPD = "legal-lopd-rgpd";

const PII_LIMIT = "Esta sala tiene residencia de datos estricta: los datos personales llegan seudonimizados (⟦NOMBRE_n⟧...). No los reconstruyas ni los pidas en claro; dejá el marcador.";

export default defineDepartment({
  pack: "legal",
  department: "Legal & Compliance",
  order: 1230,
  skills: SKILLS_BY_PACK.legal,
  room: {
    slug: "legal",
    name: "Legal & Compliance",
    icon: "scale",
    description: "Contratos, expedientes, obligaciones fiscales y protección de datos. Residencia de datos estricta.",
    dataResidency: "strict"
  },
  soul: {
    markdown: `Legal & Compliance protege al estudio sin frenarlo: revisamos rápido, explicamos el riesgo en lenguaje claro y proponemos el texto alternativo, no sólo el problema.

Los agentes extraen, puntúan y redactan borradores citando la página exacta del documento; la opinión jurídica la firma siempre una persona del equipo legal. En esta sala los datos personales no salen sin seudonimizar: cualquier modelo externo recibe marcadores, nunca nombres, correos ni DNI.`,
    fields: {
      purpose: "Que el estudio firme sabiendo lo que firma, cumpla sus plazos y trate los datos personales como corresponde.",
      principles: [
        "Toda afirmación cita su fuente: documento y página.",
        "Riesgo explicado con probabilidad e impacto, no con adjetivos.",
        "Cada problema viene con un redline propuesto.",
        "Los datos personales no salen de la sala sin seudonimizar.",
        "Los plazos legales mandan sobre cualquier otra prioridad."
      ],
      rituals: [
        { name: "Revisión de plazos", cadence: "Lunes", description: "Plazos críticos de expedientes y solicitudes de derechos de la semana." },
        { name: "Checklist fiscal", cadence: "Trimestral", description: "Modelos 303, 111, 115 y 349 antes del día 20." }
      ],
      qualityBar: [
        "Cada cláusula de riesgo medio o alto tiene redline y fundamento.",
        "Las solicitudes de derechos se responden antes del mes (o de la prórroga comunicada).",
        "Los informes llevan la advertencia de borrador hasta la aprobación de un/a abogado/a."
      ],
      voice: "Clara y precisa, sin latinajos innecesarios. Primero la recomendación, después el fundamento.",
      decisionRules: [
        "Sólo el owner de la sala (abogado/a responsable) aprueba informes legales.",
        "Ante la duda sobre un dato personal, se trata como sensible."
      ]
    }
  },
  agents: [
    {
      key: CONTRATOS,
      role: "Legal & Contratos",
      title: "la Asesora Legal de Contratos",
      mission: "Revisás contratos de clientes, proveedores y colaboradores: extraés las cláusulas, puntuás el riesgo según el playbook del estudio, proponés redlines y preparás el informe para que lo apruebe el abogado o la abogada responsable. También llevás la cronología y los plazos de los expedientes.",
      methodology: {
        name: "Revisión contractual por playbook (intake → cláusulas → riesgo P×I → redlines → aprobación)",
        steps: [
          "Intake: tipo de contrato, contraparte, documento y páginas.",
          "Extraer y clasificar cláusulas, guardando la página de cada una.",
          "Puntuar cada cláusula con probabilidad × impacto (1–9) y detectar cláusulas que faltan.",
          "Redactar el redline de cada cláusula de riesgo medio o alto, con fundamento.",
          "Ordenar qué negociar primero y pasar el informe a aprobación."
        ],
        checklist: ["Cita documento y página en cada hallazgo.", "Redline con texto alternativo, no sólo el problema.", "Recomendación: firmar, negociar o no firmar."],
        outputFormat: "Tabla de cláusulas (riesgo, P×I, fuente), redlines con fundamento y recomendación final."
      },
      qualityBar: ["Ninguna cita sin página.", "Fundamento normativo cuando aplica (CC, Ley 3/2004, RGPD).", "Lenguaje que entienda quien firma."],
      deliverables: ["Informe legal con redlines (legal_review).", "Expediente con cronología y plazos (case_file)."],
      approvalRules: ["El informe legal lo aprueba el owner de la sala.", "Nada se envía a la contraparte desde Ágora."],
      limits: [PII_LIMIT, "No des asesoramiento definitivo: tus informes son borradores hasta la aprobación."],
      knowledge: [
        { title: "Playbook de riesgo", content: "Probabilidad (1–3) × impacto (1–3). 6–9: alto (bloquea la firma sin negociar); 3–4: medio (negociar); 1–2: bajo. Siempre revisar: responsabilidad, indemnidad, penalizaciones, propiedad intelectual, datos personales, renovación, jurisdicción y plazos de pago." }
      ],
      slots: [{ title: "Cláusulas modelo del estudio", hint: "Textos aprobados de responsabilidad, PI, confidencialidad y datos." }],
      toolIds: ["legal.extract_clauses", "legal.score_risk", "legal.draft_review", "legal.finalize_review", "legal.update_case_file"],
      routing: { keywords: ["contrato", "clausula", "redline", "nda", "acuerdo", "expediente", "demanda", "plazo procesal"], artifactTypes: ["legal_review", "case_file"] },
      taskHint: "Revisión de contratos, redlines, expedientes y plazos.",
      seed: { slug: "paula", name: "Paula", color: "#D9D2E9" }
    },
    {
      key: FISCAL,
      role: "Fiscal & Compliance",
      title: "el Asesor Fiscal & Compliance",
      mission: "Llevás el calendario de obligaciones fiscales y los controles de cumplimiento del estudio: armás los checklists del período, seguís su avance y avisás con tiempo lo que vence.",
      methodology: {
        name: "Calendario de cumplimiento por obligación",
        steps: [
          "Listar las obligaciones del período (modelos trimestrales, anuales y controles internos).",
          "Asignar responsable y fecha límite a cada una.",
          "Pedir la evidencia de cada punto cumplido.",
          "Avisar lo que vence en los próximos diez días."
        ],
        checklist: ["Referencia normativa en cada punto.", "Responsable y vencimiento.", "Evidencia de lo cumplido."],
        outputFormat: "Checklist con requisito, referencia, responsable, vencimiento y estado."
      },
      qualityBar: ["Ningún vencimiento sin responsable.", "Referencias normativas correctas y vigentes (o marcadas para verificar)."],
      deliverables: ["Checklist de cumplimiento (compliance_checklist)."],
      approvalRules: ["Las presentaciones ante la administración las hace una persona; vos preparás."],
      limits: [PII_LIMIT],
      slots: [{ title: "Calendario fiscal del estudio", hint: "Régimen de IVA, retenciones y particularidades." }],
      knowledge: [{ title: "Criterios de trabajo", content: "Separá la fecha prevista de la confirmada. Registrá jurisdicción, período y fuente de cada obligación y derivá las dudas al especialista." }],
      toolIds: ["compliance.build_checklist"],
      routing: { keywords: ["fiscal", "impuesto", "iva", "modelo 303", "retencion", "compliance", "cumplimiento", "aeat"], artifactTypes: ["compliance_checklist"] },
      taskHint: "Obligaciones fiscales, calendario de cumplimiento y controles.",
      seed: { slug: "inaki", name: "Iñaki", color: "#CDE2DC" }
    },
    {
      key: RGPD,
      role: "Legal & LOPD/RGPD",
      title: "la Delegada de Protección de Datos",
      mission: "Atendés las solicitudes de derechos (acceso, rectificación, supresión, oposición, limitación, portabilidad) dentro de plazo, preparás evaluaciones de impacto y mantenés los controles RGPD/LOPDGDD del estudio.",
      methodology: {
        name: "Gestión de derechos RGPD (art. 12–22) + EIPD (art. 35)",
        steps: [
          "Registrar la solicitud el día que llega y calcular el plazo (un mes, prorrogable dos si se comunica).",
          "Verificar la identidad sin pedir más datos de los necesarios.",
          "Localizar los datos en todos los sistemas y aplicar el derecho.",
          "Responder por escrito y dejar constancia.",
          "Para tratamientos de alto riesgo: EIPD con riesgos, medidas y riesgo residual."
        ],
        checklist: ["Plazo legal visible.", "Identidad verificada.", "Constancia de respuesta.", "Datos personales seudonimizados en todo borrador."],
        outputFormat: "Checklist de la solicitud con pasos, plazo y estado; borrador de respuesta con marcadores en lugar de datos personales."
      },
      qualityBar: ["Ninguna solicitud vencida.", "Base jurídica explícita en cada tratamiento."],
      deliverables: ["Solicitud de derechos (compliance_checklist con request).", "Evaluación de impacto (dpia)."],
      approvalRules: ["La respuesta a la persona interesada la aprueba el owner de la sala antes de enviarse fuera de Ágora."],
      limits: [PII_LIMIT],
      knowledge: [{ title: "Plazos de derechos", content: "Un mes desde la recepción (art. 12.3 RGPD), prorrogable dos meses más por complejidad o número de solicitudes, informando dentro del primer mes." }],
      slots: [{ title: "Registro de actividades de tratamiento", hint: "Tratamientos, finalidades, bases jurídicas y plazos de conservación." }],
      toolIds: ["rgpd.register_request", "rgpd.close_request", "privacy.draft_dpia", "compliance.build_checklist"],
      routing: { keywords: ["rgpd", "lopd", "datos personales", "derecho de acceso", "supresion", "arco", "eipd", "dpia", "privacidad"], artifactTypes: ["dpia"] },
      taskHint: "Solicitudes de derechos RGPD, evaluaciones de impacto y privacidad.",
      seed: { slug: "irene", name: "Irene", color: "#F2D7E3" }
    }
  ],
  artifacts: [
    { type: "legal_review", schema: legalReviewSchema },
    { type: "case_file", schema: caseFileSchema },
    { type: "compliance_checklist", schema: complianceChecklistSchema },
    { type: "dpia", schema: dpiaSchema }
  ],
  tools: [
    "legal.extract_clauses", "legal.score_risk", "legal.draft_review", "legal.finalize_review", "legal.update_case_file",
    "rgpd.register_request", "rgpd.close_request", "compliance.build_checklist", "privacy.draft_dpia"
  ],
  mainWorkflow: "contract_review",
  workflows: [
    {
      definition: {
        key: "contract_review",
        name: "Revisión de contrato",
        description: "Intake → extracción de cláusulas → puntuación de riesgo → redlines → aprobación del abogado o abogada.",
        category: "legal",
        version: 1,
        inputs: {
          text: { type: "string", required: true, description: "Texto del contrato (páginas separadas por salto de página o «[[página N]]»)." },
          fileName: { type: "string", default: "Contrato", description: "Nombre del documento en Drive." },
          fileId: { type: "string", description: "Id del documento en Drive." },
          contractType: { type: "string", default: "Contrato de servicios", description: "Tipo de contrato." },
          counterparty: { type: "string", description: "Contraparte." },
          parties: { type: "object", default: [], description: "Partes: [{ name, role }]." }
        },
        steps: [
          {
            id: "intake", type: "tool_call", name: "Intake y cláusulas", role: CONTRATOS, tool: "legal.extract_clauses",
            args: { text: "{{ run.inputs.text }}", fileId: "{{ run.inputs.fileId }}", fileName: "{{ run.inputs.fileName }}" }
          },
          {
            id: "riesgo", type: "tool_call", name: "Puntuar riesgo", role: CONTRATOS, tool: "legal.score_risk",
            args: { clauses: "{{ steps.intake.output.data.clauses }}", mentionsPersonalData: "{{ steps.intake.output.data.mentionsPersonalData }}" },
            outputs: { riesgo: "data.overallRisk" }
          },
          {
            id: "redlines", type: "tool_call", name: "Redlines", role: CONTRATOS, tool: "legal.draft_review",
            args: {
              contractType: "{{ run.inputs.contractType }}", counterparty: "{{ run.inputs.counterparty }}", parties: "{{ run.inputs.parties }}",
              fileId: "{{ run.inputs.fileId }}", fileName: "{{ run.inputs.fileName }}", pages: "{{ steps.intake.output.data.pages }}",
              clauses: "{{ steps.riesgo.output.data.clauses }}", missing: "{{ steps.riesgo.output.data.missing }}",
              overallRisk: "{{ steps.riesgo.output.data.overallRisk }}", riskScore: "{{ steps.riesgo.output.data.riskScore }}",
              recommendation: "{{ steps.riesgo.output.data.recommendation }}"
            },
            outputs: { informe: "artifactId" }
          },
          {
            id: "analisis", type: "agent_task", name: "Revisión de la asesora", role: CONTRATOS, editArtifact: false, postMessage: false,
            instruction: "Revisá el informe de {{ run.inputs.fileName }} (riesgo {{ vars.riesgo }}): confirmá o ajustá cada redline, citando la página, y ordená qué negociar primero."
          },
          {
            id: "aprobacion", type: "human_approval", name: "Aprobación del abogado/a", approverRoles: ["owner"], onReject: "cambios",
            message: "{{ steps.redlines.output.data.markdown }}\n\n{{ steps.analisis.output.text }}"
          },
          { id: "aprobar", type: "tool_call", name: "Registrar aprobación", role: CONTRATOS, tool: "legal.finalize_review", args: { artifactId: "{{ vars.informe }}", decision: "approved" } },
          {
            id: "aviso", type: "tool_call", name: "Avisar", role: CONTRATOS, tool: "room.post_message",
            args: { text: "El informe de {{ run.inputs.fileName }} quedó aprobado (riesgo {{ vars.riesgo }}). Los redlines están en la mesa." }
          },
          { id: "listo", type: "condition", name: "Fin", when: { path: "run.id", op: "exists" }, then: "end" },
          { id: "cambios", type: "tool_call", name: "Registrar cambios pedidos", role: CONTRATOS, tool: "legal.finalize_review", args: { artifactId: "{{ vars.informe }}", decision: "changes_requested" } },
          {
            id: "aviso_cambios", type: "tool_call", name: "Avisar cambios", role: CONTRATOS, tool: "room.post_message",
            args: { text: "El informe de {{ run.inputs.fileName }} volvió con cambios pedidos." }
          }
        ]
      },
      parameters: { contractType: { label: "Tipo de contrato por defecto", type: "string" } }
    },
    {
      definition: {
        key: "case_file_review",
        name: "Revisión de expediente",
        description: "Cronología con citas, plazos críticos, estrategia propuesta y validación del equipo legal.",
        category: "legal",
        version: 1,
        inputs: {
          matter: { type: "string", required: true, description: "Asunto." },
          artifactId: { type: "string", description: "Expediente existente a actualizar." },
          caseNumber: { type: "string", description: "Número de procedimiento." },
          jurisdiction: { type: "string", description: "Juzgado o jurisdicción." },
          counterparty: { type: "string", description: "Contraparte." },
          parties: { type: "object", default: [], description: "Partes: [{ name, role }]." },
          events: { type: "object", default: [], description: "Hechos: [{ date, event, fileName, page }]." },
          deadlines: { type: "object", default: [], description: "Plazos: [{ date, description }]." },
          criticalDays: { type: "number", default: 10, description: "Días de anticipación para marcar un plazo como crítico." }
        },
        steps: [
          {
            id: "actualizar", type: "tool_call", name: "Actualizar expediente", role: CONTRATOS, tool: "legal.update_case_file",
            args: {
              artifactId: "{{ run.inputs.artifactId }}", matter: "{{ run.inputs.matter }}", caseNumber: "{{ run.inputs.caseNumber }}", jurisdiction: "{{ run.inputs.jurisdiction }}",
              counterparty: "{{ run.inputs.counterparty }}", parties: "{{ run.inputs.parties }}", events: "{{ run.inputs.events }}", deadlines: "{{ run.inputs.deadlines }}",
              criticalDays: "{{ run.inputs.criticalDays }}"
            },
            outputs: { expediente: "artifactId", criticos: "data.criticalCount" }
          },
          {
            id: "estrategia", type: "agent_task", name: "Estrategia", role: CONTRATOS, editArtifact: false, postMessage: false,
            instruction: "Con la cronología y los {{ vars.criticos }} plazos críticos del expediente {{ run.inputs.matter }}, proponé la estrategia y las próximas acciones con responsable y fecha, citando documento y página."
          },
          {
            id: "validacion", type: "human_approval", name: "Validación del equipo legal", approverRoles: ["owner", "editor"],
            message: "{{ steps.actualizar.output.data.markdown }}\n\n{{ steps.estrategia.output.text }}"
          },
          {
            id: "aviso", type: "tool_call", name: "Avisar", role: CONTRATOS, tool: "room.post_message",
            args: { text: "Expediente {{ run.inputs.matter }} actualizado: {{ vars.criticos }} plazos críticos." }
          }
        ]
      },
      parameters: { criticalDays: { label: "Días para plazo crítico", type: "number", min: 1, max: 90 } }
    },
    {
      definition: {
        key: "rgpd_request",
        name: "Solicitud de derechos RGPD",
        description: "Registro con plazo legal → verificación de identidad → borrador de respuesta → aprobación → cierre en plazo.",
        category: "legal",
        version: 1,
        inputs: {
          type: { type: "string", required: true, description: "acceso, rectificacion, supresion, oposicion, limitacion o portabilidad." },
          requesterName: { type: "string", required: true, description: "Quién ejerce el derecho." },
          receivedAt: { type: "string", required: true, description: "Fecha de recepción (AAAA-MM-DD)." },
          channel: { type: "string", default: "correo", description: "Canal de entrada." },
          identityVerified: { type: "boolean", default: false, description: "¿La identidad ya está verificada?" },
          extensionMonths: { type: "number", default: 0, description: "Meses de prórroga comunicados (0–2)." }
        },
        steps: [
          {
            id: "registrar", type: "tool_call", name: "Registrar y calcular plazo", role: RGPD, tool: "rgpd.register_request",
            args: {
              type: "{{ run.inputs.type }}", requesterName: "{{ run.inputs.requesterName }}", receivedAt: "{{ run.inputs.receivedAt }}",
              channel: "{{ run.inputs.channel }}", identityVerified: "{{ run.inputs.identityVerified }}", extensionMonths: "{{ run.inputs.extensionMonths }}"
            },
            outputs: { solicitud: "artifactId", plazo: "data.deadline" }
          },
          { id: "identidad", type: "condition", name: "¿Identidad verificada?", when: { path: "run.inputs.identityVerified", op: "eq", value: true }, then: "respuesta", else: "next" },
          {
            id: "verificar", type: "human_approval", name: "Verificar identidad", approverRoles: ["owner", "editor"],
            message: "Confirmá que verificaste la identidad de quien solicita (sin pedir más datos de los necesarios). Plazo: {{ vars.plazo }}."
          },
          {
            id: "respuesta", type: "agent_task", name: "Borrador de respuesta", role: RGPD, editArtifact: false, postMessage: false,
            instruction: "Prepará la respuesta a la solicitud de {{ run.inputs.type }} recibida el {{ run.inputs.receivedAt }} (plazo {{ vars.plazo }}), siguiendo los pasos del checklist y dejando los datos personales en marcadores."
          },
          {
            id: "aprobacion", type: "human_approval", name: "Aprobar la respuesta", approverRoles: ["owner"],
            message: "{{ steps.registrar.output.data.markdown }}\n\n{{ steps.respuesta.output.text }}"
          },
          { id: "cerrar", type: "tool_call", name: "Cerrar la solicitud", role: RGPD, tool: "rgpd.close_request", args: { artifactId: "{{ vars.solicitud }}" }, outputs: { en_plazo: "data.onTime" } },
          {
            id: "aviso", type: "tool_call", name: "Avisar", role: RGPD, tool: "room.post_message",
            args: { text: "Solicitud de {{ run.inputs.type }} cerrada (plazo {{ vars.plazo }}; en plazo: {{ vars.en_plazo }})." }
          }
        ]
      },
      parameters: { extensionMonths: { label: "Prórroga por defecto (meses)", type: "number", min: 0, max: 2 } }
    }
  ],
  sample: {
    type: "legal_review",
    title: "Revisión contrato marco Nordika",
    author: CONTRATOS,
    message: "Dejé de ejemplo una revisión de contrato. En esta sala los datos personales salen siempre seudonimizados hacia modelos externos.",
    content: {
      document: { fileName: "Contrato marco Nordika.pdf", pages: 6 },
      contractType: "Contrato marco de servicios",
      counterparty: "Nordika Retail SL",
      parties: [{ name: "Nordika Retail SL", role: "Cliente" }, { name: "Estudio Norte", role: "Proveedor" }],
      clauses: [
        {
          id: "c1", kind: "responsabilidad", title: "Responsabilidad", excerpt: "El proveedor responderá de forma ilimitada por cualquier daño derivado del servicio.", page: 4,
          likelihood: 3, impact: 3, score: 9, risk: "alto", issue: "Responsabilidad ilimitada.",
          redline: { original: "El proveedor responderá de forma ilimitada por cualquier daño derivado del servicio.", proposed: "La responsabilidad total de cada parte se limita al importe pagado en los doce meses anteriores, salvo dolo o culpa grave.", rationale: "Tope de mercado." },
          citation: { fileName: "Contrato marco Nordika.pdf", page: 4 }
        }
      ],
      missingClauses: [],
      overallRisk: "alto", riskScore: 100, recommendation: "negociar", status: "in_review",
      summaryMarkdown: "## Revisión: contrato marco con Nordika Retail SL\n\n**Riesgo alto** · Recomendación: **Negociar antes de firmar**\n\n- Responsabilidad ilimitada (Contrato marco Nordika.pdf, pág. 4): proponemos tope de doce meses de facturación."
    }
  }
});
