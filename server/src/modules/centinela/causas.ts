/**
 * Catálogo de causas de un bloqueo y qué puede hacer el centinela con cada una.
 * Ver README.md del módulo para la descripción funcional.
 */

export type Causa =
  | "credencial_sin_asignar"
  | "credencial_faltante"
  | "herramienta_no_asignada"
  | "sala_sin_repo"
  | "conector_no_implementado"
  | "falta_dato_persona"
  | "duplicado_obsoleto"
  | "proyecto_ejemplo"
  | "requiere_revision";

export interface CausaInfo {
  id: Causa;
  label: string;
  description: string;
  /** El centinela puede resolverlo o encaminarlo sin una persona. */
  autonomo: boolean;
  /** Qué hace el centinela (resumen corto). */
  accion: string;
}

export const CATALOGO_CAUSAS: Record<Causa, CausaInfo> = {
  credencial_sin_asignar: {
    id: "credencial_sin_asignar",
    label: "La credencial está, falta asignarla",
    description: "La credencial está en la bóveda, pero la herramienta que la usa no está habilitada en la sala o no está asignada al agente.",
    autonomo: true,
    accion: "Habilitar la herramienta que usa la credencial, asignarla al agente, reintentar la tarea y despertarlo."
  },
  credencial_faltante: {
    id: "credencial_faltante",
    label: "Falta una credencial",
    description: "La credencial que pide la tarea no existe en la bóveda.",
    autonomo: false,
    accion: "Pedir a una persona que cargue la clave en la Bóveda (campo secreto, sin mostrar el valor)."
  },
  herramienta_no_asignada: {
    id: "herramienta_no_asignada",
    label: "Falta una herramienta",
    description: "La herramienta existe en el catálogo, pero no está habilitada en la sala o no está asignada al agente que la necesita.",
    autonomo: true,
    accion: "Habilitar la herramienta en la sala, asignarla al agente si su riesgo lo permite, reintentar la tarea y despertarlo."
  },
  sala_sin_repo: {
    id: "sala_sin_repo",
    label: "Sala sin repositorio",
    description: "La sala no tiene repositorio montado (localRoot o allowedRepos) o GitHub trabaja en modo simulado.",
    autonomo: true,
    accion: "Mover la tarea a la sala con repositorio si el destino es único y seguro; si no, pedir decisión a una persona."
  },
  conector_no_implementado: {
    id: "conector_no_implementado",
    label: "Falta la herramienta del conector",
    description: "Hay credencial y conector, pero no hay herramienta registrada que los use.",
    autonomo: false,
    accion: "Dejar un pedido a una persona: implementar o habilitar la herramienta del conector."
  },
  falta_dato_persona: {
    id: "falta_dato_persona",
    label: "Falta un dato tuyo",
    description: "Falta un host, usuario, contraseña, ruta válida o una decisión que sólo puede dar una persona.",
    autonomo: false,
    accion: "Dejar un pedido corto (1 a 3 campos o sí/no) y pausar el aviso mientras espera."
  },
  duplicado_obsoleto: {
    id: "duplicado_obsoleto",
    label: "Trabajo duplicado u obsoleto",
    description: "El aviso corresponde a una tarea duplicada, marcada como duplicada o repetida en otra sala.",
    autonomo: true,
    accion: "Cerrar el aviso duplicado y dejar un solo aviso o dueño."
  },
  proyecto_ejemplo: {
    id: "proyecto_ejemplo",
    label: "Proyecto de ejemplo",
    description: "El aviso viene del cierre de un proyecto de ejemplo, demo o prueba (por ejemplo T-202).",
    autonomo: true,
    accion: "Agrupar los repetidos en uno solo, cerrarlos y no volver a generar avisos de cierre para proyectos de ejemplo."
  },
  requiere_revision: {
    id: "requiere_revision",
    label: "Necesita una mirada humana",
    description: "El centinela no reconoce la causa con seguridad.",
    autonomo: false,
    accion: "Dejar un pedido de decisión a una persona; no adivinar."
  }
};

export const CAUSAS = Object.keys(CATALOGO_CAUSAS) as Causa[];

export interface PedidoCampo {
  name: string;
  label: string;
  secreto?: boolean;
}

export interface PedidoHumano {
  question: string;
  fields: PedidoCampo[];
  decisionSiNo?: boolean;
}
