/**
 * Permisos mínimos por función. La conexión pide sólo lo que hace falta y suma permisos de a
 * poco (include_granted_scopes): vincular Drive pide drive_read; exportar una pieza, drive_write...
 */
export const IDENTITY_SCOPES = ["openid", "email", "profile"] as const;

const G = "https://www.googleapis.com/auth";

export const featureScopes = {
  drive_read: [`${G}/drive.readonly`],
  drive_write: [`${G}/drive.file`],
  gmail_read: [`${G}/gmail.readonly`],
  gmail_compose: [`${G}/gmail.compose`],
  gmail_send: [`${G}/gmail.send`],
  calendar_read: [`${G}/calendar.readonly`],
  calendar_write: [`${G}/calendar.events`],
  meet_read: [`${G}/meetings.space.readonly`],
  contacts_read: [`${G}/contacts.readonly`, `${G}/directory.readonly`]
} as const;

export type GoogleFeature = keyof typeof featureScopes;
export const googleFeatures = Object.keys(featureScopes) as GoogleFeature[];

export const featureLabels: Record<GoogleFeature, string> = {
  drive_read: "leer Google Drive",
  drive_write: "crear y actualizar archivos en Google Drive",
  gmail_read: "leer Gmail",
  gmail_compose: "crear borradores en Gmail",
  gmail_send: "enviar mails desde Gmail",
  calendar_read: "ver Google Calendar",
  calendar_write: "crear eventos en Google Calendar",
  meet_read: "leer grabaciones y transcripciones de Google Meet",
  contacts_read: "buscar contactos y el directorio"
};

export function scopesFor(features: readonly GoogleFeature[]): string[] {
  return [...new Set([...IDENTITY_SCOPES, ...features.flatMap((feature) => featureScopes[feature])])];
}

export function grantedFeatures(scopes: readonly string[]): GoogleFeature[] {
  const granted = new Set(scopes);
  // drive.readonly no alcanza para escribir, pero drive (completo) cubre ambas.
  if (granted.has(`${G}/drive`)) {
    granted.add(`${G}/drive.readonly`);
    granted.add(`${G}/drive.file`);
  }
  if (granted.has(`${G}/gmail.modify`)) {
    granted.add(`${G}/gmail.readonly`);
    granted.add(`${G}/gmail.compose`);
    granted.add(`${G}/gmail.send`);
  }
  if (granted.has(`${G}/gmail.compose`)) granted.add(`${G}/gmail.send`);
  if (granted.has(`${G}/calendar`)) {
    granted.add(`${G}/calendar.readonly`);
    granted.add(`${G}/calendar.events`);
  }
  return googleFeatures.filter((feature) => featureScopes[feature].every((scope) => granted.has(scope)));
}

export function parseFeatures(raw: string | undefined): GoogleFeature[] {
  if (!raw) return [];
  const wanted = raw.split(",").map((item) => item.trim()).filter(Boolean);
  return wanted.filter((item): item is GoogleFeature => (googleFeatures as string[]).includes(item));
}
