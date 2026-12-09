import { registerWorkflowTemplate, type WorkflowDefinition } from "../../modules/packs/index.ts";

// Flujos deterministas: las piezas las arman herramientas (no el modelo) y cada paso
// irreversible (fusionar, desplegar, activar, escribir en un servidor) pasa por una persona.

const TL = "aifactory.tech-lead";
const DEV = "aifactory.fullstack";
const OPS = "aifactory.devops";
const QA = "aifactory.qa";
const SEC = "aifactory.security";
const N8N = "aifactory.n8n";
const SUP = "aifactory.support";

export const DEMO_REPO = "estudio-norte/agora-demo";

const repoInput = { type: "string" as const, default: DEMO_REPO, description: "Repositorio en GitHub (dueño/repositorio). Sin token queda simulado." };
const cambiosInput = {
  type: "object" as const, required: true,
  description: "Archivos a escribir: [{ path, content }] (content null borra el archivo)."
};

export const featureDelivery: WorkflowDefinition = {
  key: "feature_delivery",
  name: "Entrega de funcionalidad",
  description:
    "Spec → ADR → aprobación del diseño → rama, commit y PR → pruebas en sandbox → SAST → revisión de código → fusión aprobada → despliegue aprobado → release notes.",
  category: "ai-factory",
  version: 1,
  inputs: {
    titulo: { type: "string", required: true, description: "Nombre corto de la funcionalidad." },
    pedido: { type: "string", required: true, description: "Qué se necesita y para quién." },
    requisitos: { type: "string", description: "Requisitos, uno por línea." },
    criterios: { type: "string", description: "Criterios de aceptación, uno por línea." },
    decision: {
      type: "string",
      default: "Implementarlo en una rama de trabajo con un PR chico, pruebas automatizadas y la puerta de seguridad, sin dependencias nuevas.",
      description: "Decisión de arquitectura propuesta."
    },
    repo: repoInput,
    cambios: cambiosInput,
    entorno: { type: "string", default: "produccion", description: "Entorno de despliegue." }
  },
  steps: [
    {
      id: "spec", type: "tool_call", name: "Escribir la spec", role: TL, tool: "aifactory.save_artifact",
      args: {
        type: "spec", title: "Spec: {{ run.inputs.titulo }}", note: "Spec inicial",
        content: { title: "{{ run.inputs.titulo }}", problem: "{{ run.inputs.pedido }}", requirements: "{{ run.inputs.requisitos }}", acceptanceCriteria: "{{ run.inputs.criterios }}" }
      },
      outputs: { specId: "artifactId" }
    },
    {
      id: "adr", type: "tool_call", name: "Registrar el ADR", role: TL, tool: "aifactory.save_artifact",
      args: {
        type: "adr", title: "ADR: {{ run.inputs.titulo }}", note: "ADR propuesto",
        content: {
          title: "{{ run.inputs.titulo }}", status: "proposed", context: "{{ run.inputs.pedido }}", decision: "{{ run.inputs.decision }}",
          alternatives: ["Implementarlo como cambio chico en el repo actual", "Resolverlo con un servicio externo"],
          consequences: ["El cambio entra por PR con pruebas y revisión.", "Se puede revertir con un revert del PR."]
        }
      },
      outputs: { adrId: "artifactId" }
    },
    {
      id: "aprobar_diseno", type: "human_approval", name: "Aprobar el diseño", approverRoles: ["owner", "editor"],
      message: "Revisá la spec y el ADR de «{{ run.inputs.titulo }}». Si el enfoque te cierra, aprobalo para pasar a la implementación."
    },
    {
      id: "adr_aceptado", type: "tool_call", name: "Aceptar el ADR", role: TL, tool: "aifactory.save_artifact",
      args: { artifactId: "{{ vars.adrId }}", patch: { status: "accepted" }, note: "ADR aceptado" }
    },
    {
      id: "rama", type: "tool_call", name: "Crear la rama", role: DEV, tool: "github.create_branch",
      args: { repo: "{{ run.inputs.repo }}", title: "{{ run.inputs.titulo }}" },
      outputs: { rama: "data.branch" }
    },
    {
      id: "commit", type: "tool_call", name: "Commitear el cambio", role: DEV, tool: "github.commit_files",
      args: { repo: "{{ run.inputs.repo }}", branch: "{{ vars.rama }}", message: "feat: {{ run.inputs.titulo }}", files: "{{ run.inputs.cambios }}" }
    },
    {
      id: "pr", type: "tool_call", name: "Abrir el pull request", role: DEV, tool: "github.open_pr",
      args: {
        repo: "{{ run.inputs.repo }}", head: "{{ vars.rama }}", title: "{{ run.inputs.titulo }}",
        body: "{{ run.inputs.pedido }}\n\nSpec y ADR en la sala de Tecnología de Ágora."
      },
      outputs: { pr: "data.number" }
    },
    {
      id: "ci", type: "tool_call", name: "Leer el CI", role: DEV, tool: "github.read_checks",
      args: { repo: "{{ run.inputs.repo }}", ref: "{{ vars.rama }}" }
    },
    {
      id: "cambio", type: "tool_call", name: "Registrar el cambio de código", role: DEV, tool: "aifactory.save_artifact",
      args: {
        type: "code_change", title: "PR #{{ vars.pr }}: {{ run.inputs.titulo }}", note: "PR abierto",
        content: {
          repo: "{{ run.inputs.repo }}", branch: "{{ vars.rama }}", title: "{{ run.inputs.titulo }}", description: "{{ run.inputs.pedido }}",
          files: "{{ steps.commit.output.data.files }}", commits: "{{ steps.commit.output.data.commits }}", pr: "{{ steps.pr.output.data.pr }}",
          ci: { status: "{{ steps.ci.output.data.status }}", checks: "{{ steps.ci.output.data.checks }}" },
          review: { status: "pending" }, mode: "{{ steps.commit.output.data.mode }}"
        }
      },
      outputs: { cambioId: "artifactId" }
    },
    {
      id: "qa", type: "tool_call", name: "Correr las pruebas", role: QA, tool: "sandbox.run",
      args: { artifactId: "{{ vars.cambioId }}", profile: "node-test" }
    },
    {
      id: "informe_qa", type: "tool_call", name: "Registrar el informe de pruebas", role: QA, tool: "aifactory.save_artifact",
      args: { type: "test_report", title: "Pruebas: {{ run.inputs.titulo }}", content: "{{ steps.qa.output.data.report }}", note: "Corrida del sandbox" }
    },
    {
      id: "pruebas_ok", type: "condition", name: "¿Pruebas en verde y CI sin fallas?",
      description: "Con CI real puede seguir en curso: la fusión vuelve a exigirlo en verde.",
      when: { all: [{ path: "steps.qa.output.data.ok", op: "eq", value: true }, { path: "steps.ci.output.data.status", op: "neq", value: "failure" }] },
      then: "next", else: "fail"
    },
    {
      id: "sast", type: "tool_call", name: "Análisis de seguridad", role: SEC, tool: "sast.scan",
      args: { artifactId: "{{ vars.cambioId }}" }
    },
    {
      id: "informe_sast", type: "tool_call", name: "Registrar el informe de seguridad", role: SEC, tool: "aifactory.save_artifact",
      args: { type: "security_report", title: "Seguridad: {{ run.inputs.titulo }}", content: "{{ steps.sast.output.data.report }}", note: "SAST del cambio" }
    },
    {
      id: "seguridad_ok", type: "condition", name: "¿Sin hallazgos bloqueantes?",
      when: { path: "steps.sast.output.data.blocking", op: "eq", value: 0 }, then: "next", else: "fail"
    },
    {
      id: "revision", type: "human_approval", name: "Revisión de código", approverRoles: ["owner", "editor"],
      message: "El PR #{{ vars.pr }} pasó pruebas y seguridad. Revisá el diff en la pieza «Cambio de código» y aprobá si está listo para fusionar."
    },
    {
      id: "revision_ok", type: "tool_call", name: "Marcar revisión aprobada", role: TL, tool: "aifactory.save_artifact",
      args: { artifactId: "{{ vars.cambioId }}", patch: { review: { status: "approved" } }, note: "Revisión aprobada" }
    },
    {
      id: "fusion", type: "tool_call", name: "Fusionar el PR", role: OPS, tool: "github.merge_pr",
      args: { repo: "{{ run.inputs.repo }}", number: "{{ vars.pr }}" }
    },
    {
      id: "cambio_fusionado", type: "tool_call", name: "Registrar la fusión", role: OPS, tool: "aifactory.save_artifact",
      args: { artifactId: "{{ vars.cambioId }}", patch: { pr: "{{ steps.fusion.output.data.pr }}" }, note: "PR fusionado" }
    },
    {
      id: "deploy", type: "tool_call", name: "Desplegar", role: OPS, tool: "deploy.trigger",
      args: { environment: "{{ run.inputs.entorno }}", repo: "{{ run.inputs.repo }}", ref: "{{ steps.fusion.output.data.sha }}" }
    },
    {
      id: "release_notes", type: "tool_call", name: "Publicar las release notes", role: TL, tool: "room.post_message",
      args: {
        text: "Release notes: {{ run.inputs.titulo }}\n\n{{ run.inputs.pedido }}\n\n- PR #{{ vars.pr }} fusionado ({{ steps.fusion.output.data.sha }}).\n- Pruebas: {{ steps.qa.output.summary }}\n- Seguridad: {{ steps.sast.output.summary }}\n- Despliegue {{ steps.deploy.output.data.deploymentId }} a {{ run.inputs.entorno }}."
      }
    }
  ]
};

export const bugfix: WorkflowDefinition = {
  key: "bugfix",
  name: "Corrección de bug",
  description: "Triage → reproducción en sandbox → corrección en PR → prueba de regresión → revisión → despliegue aprobado.",
  category: "ai-factory",
  version: 1,
  inputs: {
    titulo: { type: "string", required: true, description: "Resumen del bug." },
    sintoma: { type: "string", required: true, description: "Qué pasa, dónde y desde cuándo." },
    repo: repoInput,
    prueba: { type: "object", required: true, description: "Prueba de regresión que reproduce el bug: [{ path, content }]." },
    cambios: cambiosInput,
    entorno: { type: "string", default: "produccion", description: "Entorno de despliegue." }
  },
  steps: [
    {
      id: "triage", type: "tool_call", name: "Triage", role: SUP, tool: "aifactory.save_artifact",
      args: {
        type: "incident_postmortem", title: "Bug: {{ run.inputs.titulo }}", note: "Triage",
        content: { title: "{{ run.inputs.titulo }}", severity: "sev3", status: "investigating", impact: "{{ run.inputs.sintoma }}", detection: "Reporte en la sala de Tecnología." }
      },
      outputs: { bugId: "artifactId" }
    },
    {
      id: "rama", type: "tool_call", name: "Crear la rama", role: DEV, tool: "github.create_branch",
      args: { repo: "{{ run.inputs.repo }}", branch: "fix/{{ run.id }}" }, outputs: { rama: "data.branch" }
    },
    {
      id: "repro_commit", type: "tool_call", name: "Commitear la prueba que reproduce", role: DEV, tool: "github.commit_files",
      args: { repo: "{{ run.inputs.repo }}", branch: "{{ vars.rama }}", message: "test: reproduce {{ run.inputs.titulo }}", files: "{{ run.inputs.prueba }}" }
    },
    {
      id: "repro", type: "tool_call", name: "Reproducir en el sandbox", role: QA, tool: "sandbox.run",
      args: { repo: "{{ run.inputs.repo }}", ref: "{{ vars.rama }}", profile: "node-test" }
    },
    {
      id: "reproducido", type: "condition", name: "¿Se reprodujo?",
      when: { path: "steps.repro.output.data.ok", op: "eq", value: false }, then: "next", else: "fail",
      description: "Sin una prueba que falle no hay bug confirmado: el flujo se detiene."
    },
    {
      id: "fix", type: "tool_call", name: "Commitear la corrección", role: DEV, tool: "github.commit_files",
      args: { repo: "{{ run.inputs.repo }}", branch: "{{ vars.rama }}", message: "fix: {{ run.inputs.titulo }}", files: "{{ run.inputs.cambios }}" }
    },
    {
      id: "pr", type: "tool_call", name: "Abrir el pull request", role: DEV, tool: "github.open_pr",
      args: { repo: "{{ run.inputs.repo }}", head: "{{ vars.rama }}", title: "fix: {{ run.inputs.titulo }}", body: "{{ run.inputs.sintoma }}" },
      outputs: { pr: "data.number" }
    },
    {
      id: "cambio", type: "tool_call", name: "Registrar el cambio de código", role: DEV, tool: "aifactory.save_artifact",
      args: {
        type: "code_change", title: "PR #{{ vars.pr }}: fix {{ run.inputs.titulo }}", note: "Corrección",
        content: {
          repo: "{{ run.inputs.repo }}", branch: "{{ vars.rama }}", title: "fix: {{ run.inputs.titulo }}", description: "{{ run.inputs.sintoma }}",
          files: "{{ steps.fix.output.data.files }}", commits: "{{ steps.fix.output.data.commits }}", pr: "{{ steps.pr.output.data.pr }}", mode: "{{ steps.fix.output.data.mode }}"
        }
      },
      outputs: { cambioId: "artifactId" }
    },
    {
      id: "regresion", type: "tool_call", name: "Prueba de regresión", role: QA, tool: "sandbox.run",
      args: { artifactId: "{{ vars.cambioId }}", profile: "node-test" }
    },
    {
      id: "informe", type: "tool_call", name: "Registrar el informe de pruebas", role: QA, tool: "aifactory.save_artifact",
      args: { type: "test_report", title: "Regresión: {{ run.inputs.titulo }}", content: "{{ steps.regresion.output.data.report }}" }
    },
    {
      id: "regresion_ok", type: "condition", name: "¿La regresión pasa?",
      when: { path: "steps.regresion.output.data.ok", op: "eq", value: true }, then: "next", else: "fail"
    },
    {
      id: "revision", type: "human_approval", name: "Revisión de código", approverRoles: ["owner", "editor"],
      message: "La corrección de «{{ run.inputs.titulo }}» tiene su prueba de regresión en verde (PR #{{ vars.pr }}). Revisala y aprobá."
    },
    { id: "fusion", type: "tool_call", name: "Fusionar el PR", role: OPS, tool: "github.merge_pr", args: { repo: "{{ run.inputs.repo }}", number: "{{ vars.pr }}" } },
    {
      id: "deploy", type: "tool_call", name: "Desplegar", role: OPS, tool: "deploy.trigger",
      args: { environment: "{{ run.inputs.entorno }}", repo: "{{ run.inputs.repo }}", ref: "{{ steps.fusion.output.data.sha }}" }
    },
    {
      id: "cierre", type: "tool_call", name: "Cerrar el bug", role: SUP, tool: "aifactory.save_artifact",
      args: { artifactId: "{{ vars.bugId }}", patch: { status: "resolved", mitigation: "Corregido en el PR #{{ vars.pr }} y desplegado ({{ steps.deploy.output.data.deploymentId }})." }, note: "Resuelto" }
    }
  ]
};

export const securityAudit: WorkflowDefinition = {
  key: "security_audit",
  name: "Auditoría de seguridad",
  description: "Escaneo (SAST + dependencias) → triage humano → PR de corrección → verificación con un nuevo escaneo.",
  category: "ai-factory",
  version: 1,
  inputs: {
    repo: repoInput,
    ref: { type: "string", default: "main", description: "Rama o commit a auditar." },
    auditJson: { type: "object", description: "Salida de npm audit --json (opcional)." },
    cambios: { type: "object", description: "Correcciones: [{ path, content }]. Si no hay, se cierra tras el triage." }
  },
  steps: [
    { id: "sast", type: "tool_call", name: "SAST del repositorio", role: SEC, tool: "sast.scan", args: { repo: "{{ run.inputs.repo }}", ref: "{{ run.inputs.ref }}" } },
    { id: "deps", type: "tool_call", name: "Auditar dependencias", role: SEC, tool: "deps.audit", args: { repo: "{{ run.inputs.repo }}", ref: "{{ run.inputs.ref }}", auditJson: "{{ run.inputs.auditJson }}" } },
    {
      id: "informe", type: "tool_call", name: "Registrar el informe", role: SEC, tool: "aifactory.save_artifact",
      args: { type: "security_report", title: "Auditoría {{ run.inputs.repo }}", content: "{{ steps.sast.output.data.report }}", note: "SAST" },
      outputs: { informeId: "artifactId" }
    },
    {
      id: "informe_deps", type: "tool_call", name: "Registrar las dependencias", role: SEC, tool: "aifactory.save_artifact",
      args: { type: "security_report", title: "Dependencias {{ run.inputs.repo }}", content: "{{ steps.deps.output.data.report }}", note: "npm audit" }
    },
    {
      id: "triage", type: "human_approval", name: "Triage de hallazgos", approverRoles: ["owner", "editor"],
      message: "SAST: {{ steps.sast.output.summary }} Dependencias: {{ steps.deps.output.summary }} Aprobá para avanzar con las correcciones."
    },
    {
      id: "hay_cambios", type: "condition", name: "¿Hay correcciones?",
      when: { path: "run.inputs.cambios", op: "empty" }, then: "end", else: "next"
    },
    { id: "rama", type: "tool_call", name: "Crear la rama", role: DEV, tool: "github.create_branch", args: { repo: "{{ run.inputs.repo }}", branch: "security/{{ run.id }}" }, outputs: { rama: "data.branch" } },
    { id: "fix", type: "tool_call", name: "Commitear las correcciones", role: DEV, tool: "github.commit_files", args: { repo: "{{ run.inputs.repo }}", branch: "{{ vars.rama }}", message: "security: correcciones de la auditoría", files: "{{ run.inputs.cambios }}" } },
    {
      id: "pr", type: "tool_call", name: "Abrir el PR de corrección", role: DEV, tool: "github.open_pr",
      args: { repo: "{{ run.inputs.repo }}", head: "{{ vars.rama }}", title: "security: correcciones de la auditoría", body: "{{ steps.sast.output.summary }}" }
    },
    { id: "verificar", type: "tool_call", name: "Verificar con un nuevo escaneo", role: SEC, tool: "sast.scan", args: { repo: "{{ run.inputs.repo }}", ref: "{{ vars.rama }}" } },
    {
      id: "informe_final", type: "tool_call", name: "Actualizar el informe", role: SEC, tool: "aifactory.save_artifact",
      args: { artifactId: "{{ vars.informeId }}", content: "{{ steps.verificar.output.data.report }}", note: "Verificación tras las correcciones" }
    },
    {
      id: "verificado", type: "condition", name: "¿Quedó sin bloqueantes?",
      when: { path: "steps.verificar.output.data.blocking", op: "eq", value: 0 }, then: "next", else: "fail"
    },
    {
      id: "aviso", type: "tool_call", name: "Avisar en la sala", role: SEC, tool: "room.post_message",
      args: { text: "Auditoría de {{ run.inputs.repo }}: correcciones en {{ steps.pr.output.data.url }}. Verificación: {{ steps.verificar.output.summary }}" }
    }
  ]
};

export const incidentResponse: WorkflowDefinition = {
  key: "incident_response",
  name: "Respuesta a incidentes",
  description: "Detección → mitigación (con aprobación si toca un servidor) → comunicación → postmortem.",
  category: "ai-factory",
  version: 1,
  inputs: {
    titulo: { type: "string", required: true, description: "Qué está fallando." },
    severidad: { type: "string", default: "sev2", description: "sev1 (crítico) a sev4." },
    host: { type: "string", default: "app-1.hetzner.example", description: "Servidor afectado." },
    mitigacion: { type: "string", default: "docker_prune", description: "Comando de mitigación de la lista permitida (docker_prune, journal_vacuum, apt_clean, restart_service)." },
    servicio: { type: "string", description: "Servicio a reiniciar (sólo con restart_service)." },
    causa: { type: "string", description: "Causa raíz, si ya se conoce." }
  },
  steps: [
    { id: "salud", type: "tool_call", name: "Detectar: salud del servidor", role: SUP, tool: "ops.server_health", args: { host: "{{ run.inputs.host }}" } },
    {
      id: "incidente", type: "tool_call", name: "Abrir el incidente", role: SUP, tool: "aifactory.save_artifact",
      args: {
        type: "incident_postmortem", title: "Incidente: {{ run.inputs.titulo }}", note: "Detección",
        content: {
          title: "{{ run.inputs.titulo }}", severity: "{{ run.inputs.severidad }}", status: "investigating",
          detection: "{{ steps.salud.output.summary }}", impact: "{{ run.inputs.titulo }}"
        }
      },
      outputs: { incidenteId: "artifactId" }
    },
    {
      id: "mitigar", type: "tool_call", name: "Mitigar", role: OPS, tool: "ops.server_command",
      args: { host: "{{ run.inputs.host }}", command: "{{ run.inputs.mitigacion }}", service: "{{ run.inputs.servicio }}" }
    },
    {
      id: "mitigado", type: "tool_call", name: "Registrar la mitigación", role: OPS, tool: "aifactory.save_artifact",
      args: { artifactId: "{{ vars.incidenteId }}", patch: { status: "mitigated", mitigation: "{{ steps.mitigar.output.summary }}" }, note: "Mitigado" }
    },
    {
      id: "comunicar", type: "tool_call", name: "Comunicar el estado", role: SUP, tool: "room.post_message",
      args: { text: "Incidente «{{ run.inputs.titulo }}» ({{ run.inputs.severidad }}): mitigado. {{ steps.mitigar.output.summary }} Seguimos con el postmortem." }
    },
    {
      id: "postmortem_ok", type: "human_approval", name: "Revisar el postmortem", approverRoles: ["owner", "editor"],
      message: "Revisá el incidente (causa raíz y acciones) y aprobá para cerrarlo como postmortem."
    },
    {
      id: "postmortem", type: "tool_call", name: "Cerrar con postmortem", role: TL, tool: "aifactory.save_artifact",
      args: {
        artifactId: "{{ vars.incidenteId }}", note: "Postmortem",
        patch: {
          status: "postmortem", rootCause: "{{ run.inputs.causa }}",
          actionItems: [{ text: "Agregar alerta temprana para este síntoma." }, { text: "Actualizar el runbook con la mitigación aplicada." }],
          lessons: ["Revisión del postmortem: {{ steps.postmortem_ok.output.comment }}"]
        }
      }
    }
  ]
};

export const automationBuild: WorkflowDefinition = {
  key: "automation_build",
  name: "Construcción de automatización (n8n)",
  description: "Diseño del flujo → prueba con payload de ejemplo → guardado inactivo en n8n → aprobación → activación.",
  category: "ai-factory",
  version: 1,
  inputs: {
    nombre: { type: "string", required: true, description: "Nombre de la automatización." },
    descripcion: { type: "string", description: "Qué hace y para quién." },
    disparador: { type: "object", default: { type: "webhook", config: {} }, description: "{ type: webhook|cron|manual|event, config }." },
    nodos: { type: "object", required: true, description: "Nodos del flujo: [{ id, name, type, parameters }]." },
    conexiones: { type: "object", default: [], description: "Conexiones: [{ from, to, output? }]." },
    payload: { type: "object", default: {}, description: "Payload de ejemplo para la prueba." }
  },
  steps: [
    {
      id: "diseno", type: "tool_call", name: "Diseñar el flujo", role: N8N, tool: "aifactory.save_artifact",
      args: {
        type: "automation_flow", title: "Automatización: {{ run.inputs.nombre }}", note: "Diseño",
        content: {
          name: "{{ run.inputs.nombre }}", description: "{{ run.inputs.descripcion }}", status: "draft", trigger: "{{ run.inputs.disparador }}",
          nodes: "{{ run.inputs.nodos }}", edges: "{{ run.inputs.conexiones }}", samplePayload: "{{ run.inputs.payload }}"
        }
      },
      outputs: { flujoId: "artifactId" }
    },
    { id: "prueba", type: "tool_call", name: "Probar con el payload", role: N8N, tool: "n8n.test_workflow", args: { artifactId: "{{ vars.flujoId }}" } },
    {
      id: "registrar_prueba", type: "tool_call", name: "Registrar la prueba", role: N8N, tool: "aifactory.save_artifact",
      args: { artifactId: "{{ vars.flujoId }}", patch: { status: "tested", lastTest: "{{ steps.prueba.output.data.test }}" }, note: "Prueba con payload" }
    },
    { id: "prueba_ok", type: "condition", name: "¿La prueba pasó?", when: { path: "steps.prueba.output.data.ok", op: "eq", value: true }, then: "next", else: "fail" },
    { id: "guardar", type: "tool_call", name: "Guardar en n8n (inactivo)", role: N8N, tool: "n8n.save_workflow", args: { artifactId: "{{ vars.flujoId }}" } },
    {
      id: "registrar_n8n", type: "tool_call", name: "Registrar el workflow", role: N8N, tool: "aifactory.save_artifact",
      args: { artifactId: "{{ vars.flujoId }}", patch: { n8n: "{{ steps.guardar.output.data.n8n }}" }, note: "Guardado en n8n" }
    },
    {
      id: "aprobacion", type: "human_approval", name: "Aprobar la activación", approverRoles: ["owner", "editor"],
      message: "La automatización «{{ run.inputs.nombre }}» pasó la prueba ({{ steps.prueba.output.summary }}). Aprobá para activarla en n8n."
    },
    { id: "activar", type: "tool_call", name: "Activar en n8n", role: N8N, tool: "n8n.activate_workflow", args: { workflowId: "{{ steps.guardar.output.data.workflowId }}" } },
    {
      id: "activa", type: "tool_call", name: "Registrar la activación", role: N8N, tool: "aifactory.save_artifact",
      args: { artifactId: "{{ vars.flujoId }}", patch: { status: "active", n8n: { active: true } }, note: "Activada" }
    }
  ]
};

/** Reemplazo de «Monitoreo de Espacio en Disco Hetzner» (n8n). La fase de cron lo agenda. */
export const diskSpaceMonitor: WorkflowDefinition & { schedule: { cron: string; description: string; legacy: string } } = {
  key: "disk_space_monitor",
  name: "Monitoreo de espacio en disco",
  description:
    "Consulta el disco del servidor; si supera el umbral avisa en la sala, pide aprobación para limpiar (docker prune) y vuelve a medir. Reemplaza «Monitoreo de Espacio en Disco Hetzner».",
  category: "ai-factory",
  version: 1,
  inputs: {
    host: { type: "string", default: "app-1.hetzner.example", description: "Servidor a vigilar." },
    umbral: { type: "number", default: 85, description: "Porcentaje de uso a partir del cual se alerta." },
    limpieza: { type: "string", default: "docker_prune", description: "Comando de limpieza de la lista permitida." }
  },
  steps: [
    { id: "medir", type: "tool_call", name: "Medir el disco", role: SUP, tool: "ops.server_health", args: { host: "{{ run.inputs.host }}" } },
    {
      id: "supera", type: "condition", name: "¿Supera el umbral?",
      when: { path: "steps.medir.output.data.maxUsePercent", op: "gte", value: "{{ run.inputs.umbral }}" }, then: "next", else: "end"
    },
    {
      id: "alerta", type: "tool_call", name: "Avisar en la sala", role: SUP, tool: "room.post_message",
      args: { text: "Alerta de disco en {{ run.inputs.host }}: {{ steps.medir.output.summary }} (umbral {{ run.inputs.umbral }} %). Propongo {{ run.inputs.limpieza }}; necesita aprobación." }
    },
    {
      id: "limpiar", type: "tool_call", name: "Limpiar (con aprobación)", role: OPS, tool: "ops.server_command",
      args: { host: "{{ run.inputs.host }}", command: "{{ run.inputs.limpieza }}" }
    },
    { id: "verificar", type: "tool_call", name: "Volver a medir", role: SUP, tool: "ops.server_health", args: { host: "{{ run.inputs.host }}" } },
    {
      id: "resultado", type: "tool_call", name: "Informar el resultado", role: SUP, tool: "room.post_message",
      args: { text: "Limpieza en {{ run.inputs.host }}: {{ steps.limpiar.output.summary }} Ahora: {{ steps.verificar.output.summary }}" }
    }
  ],
  schedule: { cron: "0 */6 * * *", description: "Cada 6 horas.", legacy: "Monitoreo de Espacio en Disco Hetzner" }
};

export const FACTORY_WORKFLOWS = [featureDelivery, bugfix, securityAudit, incidentResponse, automationBuild, diskSpaceMonitor];

for (const definition of FACTORY_WORKFLOWS) {
  const { schedule: _schedule, ...plain } = definition as WorkflowDefinition & { schedule?: unknown };
  registerWorkflowTemplate(plain);
}
