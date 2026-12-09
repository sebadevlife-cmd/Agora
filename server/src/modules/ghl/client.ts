import { z } from "zod";
import { AppError } from "../../lib/errors.ts";

export async function ghlRequest(token: string, path: string, payload?: object) {
  let response: Response;
  try {
    response = await fetch("https://services.leadconnectorhq.com" + path, {
      method: payload ? "POST" : "GET",
      headers: { Authorization: "Bearer " + token, Version: "v3", Accept: "application/json", "Content-Type": "application/json" },
      body: payload ? JSON.stringify(payload) : undefined,
      redirect: "error", signal: AbortSignal.timeout(10000)
    });
  } catch {
    throw new AppError(502, "ghl_unknown", "GHL no confirmó el resultado. Revisá la subcuenta antes de repetir la operación.");
  }
  if (!response.ok) {
    const messages: Record<number,string> = {
      401: "GHL rechazó el token. Volvé a conectar la subcuenta.",
      403: "GHL denegó el acceso. Revisá los scopes y el plan.",
      429: "GHL limitó las solicitudes. Esperá antes de volver a intentar."
    };
    throw new AppError(502, "ghl_" + response.status, messages[response.status] || "GHL rechazó la operación o no pudo confirmar el resultado.");
  }
  return response.json();
}

export async function verifyLocation(token: string, locationId: string) {
  const result = await ghlRequest(token, "/locations/" + encodeURIComponent(locationId));
  if (!z.object({location:z.object({id:z.literal(locationId)})}).safeParse(result).success) throw new AppError(502,"ghl_location","GHL no confirmó la subcuenta indicada.");
}

export async function findContact(token: string, locationId: string, email: string) {
  const query = new URLSearchParams({locationId, email, limit: "1"});
  const data = await ghlRequest(token, "/contacts/lookup?" + query);
  const contacts = z.object({contacts:z.array(z.object({id:z.string().min(1),locationId:z.literal(locationId)}))}).safeParse(data);
  if (!contacts.success) throw new AppError(502,"ghl_location","La respuesta de contactos no corresponde a la subcuenta.");
  return contacts.data.contacts[0]?.id;
}
