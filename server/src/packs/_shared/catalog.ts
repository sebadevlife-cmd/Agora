/** Qué registró cada pack de departamento (para la interfaz, el seed y los tests). */
export interface DepartmentEntry {
  pack: string;
  department: string;
  roomSlug: string;
  agents: Array<{ templateKey: string; slug: string; name: string; role: string }>;
  artifactTypes: string[];
  workflows: string[];
  mainWorkflow: string;
  tools: string[];
  dataResidency: "standard" | "strict";
}

const departments = new Map<string, DepartmentEntry>();

export function addDepartment(entry: DepartmentEntry): void {
  if (departments.has(entry.pack)) throw new Error(`El pack ${entry.pack} ya está registrado.`);
  departments.set(entry.pack, entry);
}

export const listDepartments = () => [...departments.values()].sort((a, b) => a.pack.localeCompare(b.pack));
export const getDepartment = (pack: string) => departments.get(pack);
