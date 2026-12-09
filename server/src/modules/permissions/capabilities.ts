import { listTools, type ToolDefinition } from "../tools/registry.ts";

export interface CapabilityInfo {
  id: string;
  label: string;
  description: string;
  sensitive: boolean;
}

/** Capacidades conocidas de antemano; las derivadas de cada tool se suman al catálogo solas. */
const known: CapabilityInfo[] = [
  { id: "crm.read", label: "Leer el CRM", description: "Consultar contactos, cuentas y oportunidades.", sensitive: false },
  { id: "crm.write", label: "Modificar el CRM", description: "Crear o editar contactos, cuentas y oportunidades.", sensitive: true },
  { id: "ads.publish", label: "Publicar anuncios", description: "Lanzar o modificar campañas pagas.", sensitive: true },
  { id: "billing.manage", label: "Gestionar facturación", description: "Cobros, reembolsos, facturas y suscripciones.", sensitive: true },
  { id: "email.send", label: "Enviar correos", description: "Mandar correos en nombre del equipo.", sensitive: true },
  { id: "code.merge", label: "Integrar código", description: "Fusionar cambios en ramas protegidas.", sensitive: true },
  { id: "deploy.production", label: "Desplegar a producción", description: "Publicar versiones en el entorno productivo.", sensitive: true }
];

const explicit = new Map<string, string[]>();

/** Un pack declara qué capacidades exige su tool (se suman a las derivadas por dominio y riesgo). */
export function registerToolCapabilities(toolId: string, capabilities: string[]): void {
  explicit.set(toolId, [...new Set([...(explicit.get(toolId) ?? []), ...capabilities])]);
}

const patterns: Array<[RegExp, string]> = [
  [/^(email|gmail|mail|outlook)\.(send|reply|forward)/, "email.send"],
  [/^(ads|meta_ads|google_ads|linkedin_ads)\.(publish|launch|create|update)/, "ads.publish"],
  [/^(github|gitlab|git|code)\.(merge|push_protected)/, "code.merge"],
  [/^deploy\.(prod|production)/, "deploy.production"],
  [/^(billing|stripe|payments|invoices?)\.(?!read|list|get)/, "billing.manage"]
];

const verbOf: Record<ToolDefinition<any>["risk"], string> = { read: "read", write: "write", external: "external", publish: "publish" };

/** Capacidades que exige una tool: <dominio>.<riesgo> + patrones sensibles + las declaradas por el pack. */
export function capabilitiesFor(tool: Pick<ToolDefinition<any>, "id" | "risk">): string[] {
  const domain = tool.id.split(".")[0]!;
  const caps = new Set([`${domain}.${verbOf[tool.risk]}`]);
  for (const [pattern, capability] of patterns) if (pattern.test(tool.id)) caps.add(capability);
  for (const capability of explicit.get(tool.id) ?? []) caps.add(capability);
  return [...caps];
}

export function capabilityCatalog(): CapabilityInfo[] {
  const byId = new Map(known.map((item) => [item.id, item]));
  for (const tool of listTools()) {
    for (const id of capabilitiesFor(tool)) {
      if (!byId.has(id)) {
        byId.set(id, { id, label: id, description: `Derivada de la herramienta «${tool.name}».`, sensitive: tool.risk === "publish" || tool.risk === "external" });
      }
    }
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export const CAPABILITY_PATTERN = /^(\*|[a-z][a-z0-9_]*(\.([a-z][a-z0-9_]*|\*))*)$/;

/** "crm.*" cubre "crm.write"; "*" cubre todo. Devuelve la especificidad (más alto = más específico) o -1. */
export function capabilityMatch(pattern: string, capability: string): number {
  if (pattern === capability) return 2;
  if (pattern === "*") return 0;
  if (pattern.endsWith(".*")) return capability.startsWith(pattern.slice(0, -1)) ? 1 : -1;
  return -1;
}
