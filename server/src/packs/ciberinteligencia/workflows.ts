import type { WorkflowDefinition } from "../../modules/packs/index.ts";
import { CTI_ANALISTA, CTI_ARQUITECTURA, CTI_ENTORNO } from "./agents.ts";

/**
 * Piloto CTI: una sola sala, cinco etapas deterministas.
 * Las herramientas arman la evidencia; el modelo no decide ni ejecuta mitigaciones.
 */
export const permissionWatch: WorkflowDefinition = {
  key: "cti_permission_watch",
  name: "Vigilancia de permisos de la sala",
  description:
    "Compara los permisos efectivos con la línea base aprobada, opaca identificadores, correlaciona el impacto, guarda el hallazgo y propone una decisión con tarjeta A2UI. No ejecuta la mitigación.",
  category: "ciberinteligencia",
  version: 1,
  inputs: {
    sala: { type: "string", required: true, description: "Sala a vigilar (id, slug o nombre)." },
    aviso: { type: "string", description: "Aviso público o fuente externa a contrastar con el inventario." },
    activos: { type: "object", default: [], description: "Activos inventariados: lista de nombres autorizados." },
    periodoDias: { type: "number", default: 30, description: "Días de historial de uso a revisar." }
  },
  steps: [
    {
      id: "collect_signals",
      type: "tool_call",
      name: "Recoger señales y comparar con la línea base",
      role: CTI_ENTORNO,
      tool: "cti.snapshot_permissions",
      args: { sala: "{{ run.inputs.sala }}", aviso: "{{ run.inputs.aviso }}", periodoDias: "{{ run.inputs.periodoDias }}" },
      outputs: { fingerprint: "data.fingerprint", salaObjetivo: "data.targetRoomId" }
    },
    {
      id: "mask_and_normalize",
      type: "tool_call",
      name: "Opacar identificadores y normalizar la evidencia",
      role: CTI_ANALISTA,
      tool: "cti.mask",
      args: { snapshot: "{{ steps.collect_signals.output.data.snapshot }}" }
    },
    {
      id: "correlate_and_anticipate",
      type: "tool_call",
      name: "Correlacionar el cambio y anticipar el impacto",
      role: CTI_ANALISTA,
      tool: "cti.correlate",
      args: {
        targetRoomId: "{{ steps.collect_signals.output.data.targetRoomId }}",
        differences: "{{ steps.collect_signals.output.data.differences }}",
        masked: "{{ steps.mask_and_normalize.output.data.masked }}",
        externalAllowed: "{{ steps.mask_and_normalize.output.data.externalAllowed }}",
        aviso: "{{ run.inputs.aviso }}",
        activos: "{{ run.inputs.activos }}",
        periodoDias: "{{ run.inputs.periodoDias }}"
      }
    },
    {
      id: "persist_intelligence",
      type: "tool_call",
      name: "Guardar el hallazgo versionado",
      role: CTI_ANALISTA,
      tool: "cti.persist_finding",
      args: {
        targetRoomId: "{{ steps.collect_signals.output.data.targetRoomId }}",
        targetRoomName: "{{ steps.collect_signals.output.data.targetRoomName }}",
        fingerprint: "{{ steps.collect_signals.output.data.fingerprint }}",
        correlation: "{{ steps.correlate_and_anticipate.output.data }}",
        differences: "{{ steps.collect_signals.output.data.differences }}"
      },
      outputs: { hallazgo: "artifactId", findingKey: "data.findingKey" }
    },
    {
      id: "propose_actions",
      type: "tool_call",
      name: "Proponer la decisión con tarjeta",
      role: CTI_ARQUITECTURA,
      tool: "cti.propose_decision",
      args: {
        targetRoomId: "{{ steps.collect_signals.output.data.targetRoomId }}",
        targetRoomName: "{{ steps.collect_signals.output.data.targetRoomName }}",
        findingArtifactId: "{{ steps.persist_intelligence.output.artifactId }}",
        findingKey: "{{ steps.persist_intelligence.output.data.findingKey }}",
        fingerprint: "{{ steps.collect_signals.output.data.fingerprint }}",
        correlation: "{{ steps.correlate_and_anticipate.output.data }}",
        differences: "{{ steps.collect_signals.output.data.differences }}"
      }
    }
  ]
};

