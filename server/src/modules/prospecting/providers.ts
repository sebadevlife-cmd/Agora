import { z } from "zod";
import { badRequest } from "../../lib/errors.ts";
import type { Runtime } from "../jobs/runtime.ts";
import { vaultOf } from "../vault/module.ts";
import { email, line, type Brief, type Lead, type Mail } from "./engine.ts";

export const footer = "Si preferís no recibir más mensajes, respondé BAJA.";
type Credentials = Runtime | ((name: string) => Promise<string>);
async function credential(rt: Credentials, org: string, name: string) {
  if (process.env.MARKETING_CONNECTORS_MODE === "mock") throw badRequest("gtm_mock", "Conectores en modo de prueba.");
  try {
    return typeof rt === "function" ? await rt(name) : await vaultOf(rt).reveal(rt.db, org, name);
  } catch {
    throw badRequest("gtm_setup", "Configurá " + name + " en la bóveda de Rooms.");
  }
}
async function hunter(key: string, path: string, body?: object) {
  try {
    const response = await fetch("https://api.hunter.io/v2/" + path, {
      headers: { "X-API-KEY": key, "Content-Type": "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(12000),
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) throw Error();
    return ((await response.json()) as { data: unknown }).data;
  } catch {
    throw badRequest("gtm_hunter", "Hunter no pudo completar la consulta. Revisá el filtro, la clave y el saldo.");
  }
}
export async function discover(rt: Credentials, org: string, b: Brief, offset: number) {
  const key = await credential(rt, org, "gtm.hunter");
  const query = [b.segment, b.market].filter(Boolean).join(" in ");
  const companies = z
    .array(z.object({ domain: line(200), organization: z.string().nullish() }))
    .parse(await hunter(key, "discover", { query, limit: 5, offset }))
    .slice(0, 5);
  const hits = await Promise.allSettled(
    companies.map(async (company) => {
      const params = new URLSearchParams({ domain: company.domain, type: "personal", limit: "5" });
      const result = z
        .object({
          emails: z.array(
            z.object({
              value: email,
              first_name: z.string().nullish(),
              last_name: z.string().nullish(),
              position: z.string().nullish(),
              verification: z.object({ status: z.string().nullish() }).nullish(),
            }),
          ),
        })
        .parse(await hunter(key, "domain-search?" + params));
      return result.emails
        .filter((p) => p.verification?.status !== "invalid")
        .map(
          (p) =>
            ({
              email: p.value,
              company: company.organization || company.domain,
              name: [p.first_name, p.last_name].filter(Boolean).join(" "),
              role: p.position || "",
              signal: "",
              market: "",
              sector: "",
            }) satisfies Lead,
        );
    }),
  );
  const failed = hits.filter((h) => h.status === "rejected").length;
  if (failed && failed === companies.length)
    throw badRequest("gtm_hunter", "No se pudieron consultar los dominios. Revisá los créditos en Hunter.");
  return {
    rows: hits.flatMap((h) => (h.status === "fulfilled" ? h.value : [])),
    failed,
    domains: companies.map((c) => c.domain),
  };
}
export async function verifyEmail(rt: Credentials, org: string, address: string) {
  const key = await credential(rt, org, "gtm.hunter");
  const data = z
    .object({ status: z.string(), email })
    .parse(await hunter(key, "email-verifier?" + new URLSearchParams({ email: address })));
  if (data.email !== address) throw badRequest("gtm_verify", "El correo recibido no coincide.");
  return data.status === "valid" ? "valid" : data.status === "invalid" ? "invalid" : "unknown";
}
const account = z.object({ apiKey: line(500), senderEmail: email, senderName: line(120) });
export async function sender(rt: Credentials, org: string) {
  const raw = await credential(rt, org, "gtm.brevo");
  try {
    return account.parse(JSON.parse(raw));
  } catch {
    throw badRequest("gtm_sender", "Revisá la cuenta de envío en la bóveda.");
  }
}
export async function deliver(config: z.infer<typeof account>, to: string, message: Mail) {
  try {
    const r = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      headers: { "api-key": config.apiKey, "content-type": "application/json" },
      body: JSON.stringify({
        sender: { name: config.senderName, email: config.senderEmail },
        to: [{ email: to }],
        subject: message.subject,
        textContent: message.body + "\n\n" + footer,
      }),
    });
    if (r.status >= 400 && r.status < 500 && r.status !== 408) return { kind: "failed" as const };
    if (r.ok) {
      const data = z.object({ messageId: line(500) }).parse(await r.json());
      return { kind: "sent" as const, providerId: data.messageId };
    }
  } catch {
    /* A timeout can follow acceptance. Never repeat an uncertain send. */
  }
  return { kind: "unknown" as const };
}
