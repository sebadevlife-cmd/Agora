import { badRequest } from "../../../lib/errors.ts";
import type { Finding, Severity } from "../artifacts.ts";

const severity = (value: unknown): Severity => {
  switch (String(value).toLowerCase()) {
    case "critical": return "critical";
    case "high": return "high";
    case "moderate":
    case "medium": return "medium";
    case "low": return "low";
    default: return "info";
  }
};

const cweOf = (value: unknown): string | undefined => {
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === "string" && /^CWE-\d+$/.test(first) ? first : undefined;
};

/**
 * Convierte la salida de `npm audit --json` (formato 2, npm 7+, o el formato 1 con
 * `advisories`) en hallazgos del informe de seguridad.
 */
export function parseNpmAudit(raw: unknown): Finding[] {
  let data: any = raw;
  if (typeof raw === "string") {
    try {
      data = JSON.parse(raw);
    } catch {
      throw badRequest("invalid_audit", "La salida de npm audit no es JSON válido.");
    }
  }
  if (!data || typeof data !== "object") throw badRequest("invalid_audit", "La salida de npm audit no tiene el formato esperado.");
  const findings: Finding[] = [];
  if (data.vulnerabilities && typeof data.vulnerabilities === "object") {
    for (const [name, vuln] of Object.entries<any>(data.vulnerabilities)) {
      const advisories = (Array.isArray(vuln.via) ? vuln.via : []).filter((via: unknown) => via && typeof via === "object");
      const fix = vuln.fixAvailable === true ? "Hay una versión corregida: npm audit fix."
        : vuln.fixAvailable && typeof vuln.fixAvailable === "object"
          ? `Actualizá ${vuln.fixAvailable.name}@${vuln.fixAvailable.version}${vuln.fixAvailable.isSemVerMajor ? " (cambio mayor)" : ""}.`
          : "Sin corrección publicada: evaluá reemplazar la dependencia o mitigar.";
      if (!advisories.length) {
        findings.push({
          id: `npm:${name}:transitive`, ruleId: "npm-audit.transitive", title: `${name} depende de un paquete vulnerable (${(vuln.via ?? []).join(", ")})`,
          severity: severity(vuln.severity), package: `${name}@${vuln.range ?? "*"}`, recommendation: fix, status: "open"
        });
        continue;
      }
      for (const advisory of advisories) {
        findings.push({
          id: `npm:${name}:${advisory.source ?? advisory.url ?? advisory.title}`,
          ruleId: advisory.url ? String(advisory.url).split("/").pop()! : `npm-audit.${advisory.source ?? "advisory"}`,
          title: String(advisory.title ?? `Vulnerabilidad en ${name}`).slice(0, 500),
          severity: severity(advisory.severity ?? vuln.severity),
          ...(cweOf(advisory.cwe) ? { cwe: cweOf(advisory.cwe)! } : {}),
          package: `${advisory.name ?? name}@${advisory.range ?? vuln.range ?? "*"}`,
          recommendation: fix,
          status: "open"
        });
      }
    }
  } else if (data.advisories && typeof data.advisories === "object") {
    for (const [id, advisory] of Object.entries<any>(data.advisories)) {
      findings.push({
        id: `npm:${advisory.module_name}:${id}`, ruleId: `npm-audit.${id}`, title: String(advisory.title ?? "Vulnerabilidad").slice(0, 500),
        severity: severity(advisory.severity), ...(cweOf(advisory.cwe) ? { cwe: cweOf(advisory.cwe)! } : {}),
        package: `${advisory.module_name}@${advisory.vulnerable_versions ?? "*"}`,
        recommendation: advisory.recommendation ? String(advisory.recommendation).slice(0, 2000) : "Actualizá la dependencia.",
        status: "open"
      });
    }
  } else if (!("auditReportVersion" in data) && !("metadata" in data)) {
    throw badRequest("invalid_audit", "La salida de npm audit no tiene el formato esperado.");
  }
  return findings;
}

/** Salida simulada y estable de npm audit (formato 2) para demos sin red. */
export const MOCK_NPM_AUDIT = {
  auditReportVersion: 2,
  vulnerabilities: {
    "lodash": {
      name: "lodash", severity: "high", isDirect: true, range: "<4.17.21", nodes: ["node_modules/lodash"],
      via: [{ source: 1106913, name: "lodash", title: "Command Injection in lodash", url: "https://github.com/advisories/GHSA-35jh-r3h4-6jhm", severity: "high", cwe: ["CWE-77", "CWE-94"], range: "<4.17.21" }],
      fixAvailable: { name: "lodash", version: "4.17.21", isSemVerMajor: false }
    },
    "minimist": {
      name: "minimist", severity: "moderate", isDirect: false, range: "<1.2.6", nodes: ["node_modules/minimist"],
      via: [{ source: 1096466, name: "minimist", title: "Prototype Pollution in minimist", url: "https://github.com/advisories/GHSA-xvch-5gv4-984h", severity: "moderate", cwe: ["CWE-1321"], range: "<1.2.6" }],
      fixAvailable: true
    }
  },
  metadata: { vulnerabilities: { info: 0, low: 0, moderate: 1, high: 1, critical: 0, total: 2 } }
};
