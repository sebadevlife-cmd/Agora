import { registerWorkflowTemplate } from "./registry.ts";

// Plantilla base del núcleo. Los packs (Marketing, AI Factory...) registran las suyas.

registerWorkflowTemplate({
  key: "revision-con-aprobacion",
  name: "Revisión con aprobación",
  description: "Un agente prepara la propuesta en la mesa de trabajo, una persona la aprueba y el agente avisa en la sala.",
  category: "general",
  version: 1,
  inputs: {
    pedido: { type: "string", required: true, description: "Qué hay que preparar o cambiar." }
  },
  steps: [
    {
      id: "borrador",
      type: "agent_task",
      name: "Preparar la propuesta",
      instruction: "{{ run.inputs.pedido }}",
      outputs: { version: "revisionLabel", resumen: "text" }
    },
    {
      id: "aprobacion",
      type: "human_approval",
      name: "Aprobar la propuesta",
      message: "Revisá la propuesta ({{ vars.version }}) y aprobala para cerrar el ciclo."
    },
    {
      id: "aviso",
      type: "tool_call",
      name: "Avisar en la sala",
      agent: "{{ steps.borrador.agentId }}",
      tool: "room.post_message",
      args: { text: "Propuesta aprobada: {{ vars.resumen }}" }
    }
  ]
});
