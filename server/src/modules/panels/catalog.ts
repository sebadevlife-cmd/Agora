/**
 * Catálogo de widgets del panel de mando y plantillas por tipo de sala.
 * El backend es la única fuente de verdad: la UI y la tool room.panel leen
 * estas definiciones y no inventan kinds.
 */

export type WidgetSize = "sm" | "md" | "lg";
export type PackKey =
  | "ciberinteligencia"
  | "marketing"
  | "ventas"
  | "producto"
  | "soporte"
  | "legal"
  | "talento"
  | "direccion"
  | "operaciones-finanzas"
  | "ai-factory"
  | "default";

export interface WidgetCatalogEntry {
  kind: string;
  label: string;
  description: string;
  defaultSize: WidgetSize;
  /** Packs donde el widget está disponible. Ausente = todas las salas. */
  packs?: readonly PackKey[];
}

export interface TemplateWidget {
  kind: string;
  size?: WidgetSize;
}

export const DEFAULT_CTI_CONTROLS = {
  health: true,
  network: true,
  audit: true,
  forensic: true,
  inApp: true,
  email: false,
  webhook: false,
  diskPct: 92
} as const;

export type CtiControls = {
  health: boolean;
  network: boolean;
  audit: boolean;
  forensic: boolean;
  inApp: boolean;
  email: boolean;
  webhook: boolean;
  diskPct: number;
};

export const WIDGETS: readonly WidgetCatalogEntry[] = [
  {
    kind: "status",
    label: "Estado de la sala",
    description: "Personas, agentes, tareas abiertas, avisos y aprobaciones en un vistazo.",
    defaultSize: "lg"
  },
  {
    kind: "tasks",
    label: "Tareas de la mesa",
    description: "Tareas abiertas con su estado y responsable.",
    defaultSize: "md"
  },
  {
    kind: "alerts",
    label: "Avisos abiertos",
    description: "Lo que pide atención de una persona en esta sala.",
    defaultSize: "md"
  },
  {
    kind: "approvals",
    label: "Aprobaciones pendientes",
    description: "Pedidos de herramientas que esperan un sí humano.",
    defaultSize: "md"
  },
  {
    kind: "artifacts",
    label: "Piezas de la sala",
    description: "Entregables y piezas vigentes, con su tipo y fecha.",
    defaultSize: "md"
  },
  {
    kind: "activity",
    label: "Actividad reciente",
    description: "Últimos mensajes de la conversación, con autor y hora.",
    defaultSize: "md"
  },
  {
    kind: "agents",
    label: "Equipo de la sala",
    description: "Personas y agentes que participan, con su rol.",
    defaultSize: "md"
  },
  {
    kind: "usage",
    label: "Consumo de IA",
    description: "Gasto y tokens atribuidos a la sala en los últimos 7 días.",
    defaultSize: "md"
  },
  {
    kind: "servers",
    label: "Servidores vigilados",
    description: "Servidores SSH registrados, si tienen clave en la bóveda y si están habilitados.",
    defaultSize: "lg",
    packs: ["ciberinteligencia", "ai-factory", "operaciones-finanzas"]
  },
  {
    kind: "cti.findings",
    label: "Hallazgos CTI",
    description: "Hallazgos de ciberinteligencia, decisiones pendientes y líneas base aprobadas.",
    defaultSize: "md",
    packs: ["ciberinteligencia"]
  },
  {
    kind: "cti.rules",
    label: "Controles y alertas",
    description: "Qué chequeos de seguridad y qué canales de alerta quedan activos para esta sala.",
    defaultSize: "md",
    packs: ["ciberinteligencia"]
  },
  {
    kind: "prospecting",
    label: "Prospección",
    description: "Campañas de la sala y avance de contactos por etapa.",
    defaultSize: "lg",
    packs: ["marketing", "ventas"]
  }
];

const WIDGET_BY_KIND = new Map(WIDGETS.map((entry) => [entry.kind, entry]));

export const widgetEntry = (kind: string): WidgetCatalogEntry | undefined => WIDGET_BY_KIND.get(kind);

const PACK_BY_SLUG: Record<string, PackKey> = {
  ciberinteligencia: "ciberinteligencia",
  marketing: "marketing",
  ventas: "ventas",
  producto: "producto",
  soporte: "soporte",
  legal: "legal",
  talento: "talento",
  direccion: "direccion",
  "operaciones-finanzas": "operaciones-finanzas",
  finanzas: "operaciones-finanzas",
  "ai-factory": "ai-factory",
  aifactory: "ai-factory"
};

export const PACK_LABELS: Record<PackKey, string> = {
  ciberinteligencia: "Ciberinteligencia",
  marketing: "Marketing",
  ventas: "Ventas",
  producto: "Producto",
  soporte: "Soporte",
  legal: "Legal",
  talento: "Talento",
  direccion: "Dirección",
  "operaciones-finanzas": "Operaciones y finanzas",
  "ai-factory": "AI Factory",
  default: "Sala"
};

export function normalizePack(room: { slug: string; name?: string }): PackKey {
  const slug = String(room.slug ?? "").toLowerCase();
  if (PACK_BY_SLUG[slug]) return PACK_BY_SLUG[slug]!;
  const name = String(room.name ?? "").toLowerCase();
  if (/ciberinteligencia|ciberinteligente/.test(name)) return "ciberinteligencia";
  if (/marketing/.test(name)) return "marketing";
  if (/ventas/.test(name)) return "ventas";
  if (/operaciones|finanzas/.test(name)) return "operaciones-finanzas";
  if (/ai factory|aifactory/.test(name)) return "ai-factory";
  if (/dirección|direccion/.test(name)) return "direccion";
  return "default";
}

export function widgetAllowed(kind: string, pack: PackKey): boolean {
  const entry = widgetEntry(kind);
  if (!entry) return false;
  return !entry.packs || entry.packs.includes(pack);
}

export function catalogFor(pack: PackKey, widgets: readonly { kind: string }[]) {
  const added = new Set(widgets.map((widget) => widget.kind));
  return WIDGETS.filter((entry) => !entry.packs || entry.packs.includes(pack)).map((entry) => ({
    kind: entry.kind,
    label: entry.label,
    description: entry.description,
    defaultSize: entry.defaultSize,
    added: added.has(entry.kind)
  }));
}

export const TEMPLATES: Record<PackKey, readonly TemplateWidget[]> = {
  ciberinteligencia: [
    { kind: "servers", size: "lg" },
    { kind: "cti.findings", size: "md" },
    { kind: "cti.rules", size: "md" },
    { kind: "status", size: "lg" },
    { kind: "alerts", size: "md" }
  ],
  marketing: [
    { kind: "status", size: "lg" },
    { kind: "prospecting", size: "lg" },
    { kind: "artifacts", size: "md" },
    { kind: "usage", size: "md" },
    { kind: "alerts", size: "md" },
    { kind: "tasks", size: "md" }
  ],
  ventas: [
    { kind: "status", size: "lg" },
    { kind: "prospecting", size: "lg" },
    { kind: "tasks", size: "md" },
    { kind: "approvals", size: "md" }
  ],
  direccion: [
    { kind: "usage", size: "lg" },
    { kind: "status", size: "lg" },
    { kind: "tasks", size: "md" },
    { kind: "alerts", size: "md" },
    { kind: "artifacts", size: "md" }
  ],
  "operaciones-finanzas": [
    { kind: "usage", size: "lg" },
    { kind: "status", size: "lg" },
    { kind: "tasks", size: "md" },
    { kind: "alerts", size: "md" },
    { kind: "approvals", size: "md" }
  ],
  "ai-factory": [
    { kind: "status", size: "lg" },
    { kind: "agents", size: "md" },
    { kind: "tasks", size: "md" },
    { kind: "artifacts", size: "lg" },
    { kind: "approvals", size: "md" }
  ],
  producto: [
    { kind: "status", size: "lg" },
    { kind: "artifacts", size: "md" },
    { kind: "tasks", size: "md" },
    { kind: "activity", size: "md" }
  ],
  soporte: [
    { kind: "status", size: "lg" },
    { kind: "alerts", size: "md" },
    { kind: "tasks", size: "md" },
    { kind: "artifacts", size: "md" }
  ],
  legal: [
    { kind: "status", size: "lg" },
    { kind: "artifacts", size: "md" },
    { kind: "approvals", size: "md" },
    { kind: "tasks", size: "md" }
  ],
  talento: [
    { kind: "status", size: "lg" },
    { kind: "agents", size: "md" },
    { kind: "tasks", size: "md" },
    { kind: "activity", size: "md" }
  ],
  default: [
    { kind: "status", size: "lg" },
    { kind: "tasks", size: "md" },
    { kind: "artifacts", size: "md" },
    { kind: "activity", size: "md" }
  ]
};

export const templateFor = (pack: PackKey): readonly TemplateWidget[] => TEMPLATES[pack];

export function defaultConfigFor(kind: string): Record<string, unknown> {
  return kind === "cti.rules" ? { ...DEFAULT_CTI_CONTROLS } : {};
}

const truthy = (value: unknown, fallback: boolean): boolean =>
  typeof value === "boolean" ? value : value === "true" ? true : value === "false" ? false : fallback;

/** Normaliza la configuración de cti.rules: sólo claves conocidas y umbral 50–99. */
export function normalizeCtiConfig(input: Record<string, unknown>): CtiControls {
  const rawDisk = Number(input.diskPct);
  const diskPct = Number.isFinite(rawDisk) ? Math.min(99, Math.max(50, Math.round(rawDisk))) : DEFAULT_CTI_CONTROLS.diskPct;
  return {
    health: truthy(input.health, DEFAULT_CTI_CONTROLS.health),
    network: truthy(input.network, DEFAULT_CTI_CONTROLS.network),
    audit: truthy(input.audit, DEFAULT_CTI_CONTROLS.audit),
    forensic: truthy(input.forensic, DEFAULT_CTI_CONTROLS.forensic),
    inApp: truthy(input.inApp, DEFAULT_CTI_CONTROLS.inApp),
    email: truthy(input.email, DEFAULT_CTI_CONTROLS.email),
    webhook: truthy(input.webhook, DEFAULT_CTI_CONTROLS.webhook),
    diskPct
  };
}
