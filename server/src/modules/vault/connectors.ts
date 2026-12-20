import { SECRET_NAME } from "./service.ts";

export interface ConnectorField {
  name: string;
  label: string;
  hint: string;
  multiline?: boolean;
}

export interface ConnectorDef {
  id: string;
  name: string;
  group: string;
  summary: string;
  fields: ConnectorField[];
}

export type ConnectorState = "conectado" | "sin-conectar";

/**
 * Servicios que la app ya sabe usar. Cada campo es un secreto de la bóveda:
 * el panel muestra si está cargado y nunca el valor.
 */
export const CONNECTOR_CATALOG: ConnectorDef[] = [
  {
    id: "prospecting",
    name: "Prospección",
    group: "Marketing",
    summary: "Búsqueda, verificación, envíos autorizados y respuestas.",
    fields: [
      { name: "gtm.hunter", label: "Hunter", hint: "Clave de Hunter para buscar y verificar correos." },
      { name: "gtm.brevo", label: "Brevo", hint: "JSON con apiKey, senderName y senderEmail. Solo contactos con permiso.", multiline: true },
      { name: "gtm.inbound", label: "Respuestas", hint: "Token aleatorio compartido con tu automatización de respuestas (mínimo 32 caracteres)." }
    ]
  },
  {
    id: "github",
    name: "GitHub",
    group: "Código",
    summary: "Repos, ramas, checks y pull requests de la fábrica.",
    fields: [{ name: "github.token", label: "Token", hint: "Fine-grained PAT: Contents, Metadata; para CI agregá Actions y Commit statuses (Read-only). Checks no existe en Fine-grained." }]
  },
  {
    id: "git",
    name: "Git",
    group: "Código",
    summary: "Push a un remoto que no es GitHub.",
    fields: [{ name: "git.token", label: "Token", hint: "Credencial del host que la sala tiene permitido." }]
  },
  {
    id: "n8n",
    name: "n8n",
    group: "Automatización",
    summary: "Workflows de la fábrica y disparos de marketing.",
    fields: [
      { name: "n8n.api_key", label: "API key de la fábrica", hint: "La URL de la fábrica sale de N8N_BASE_URL." },
      { name: "n8n.credentials", label: "Credencial de marketing", hint: "JSON con baseUrl, apiKey y webhookBaseUrl.", multiline: true },
      { name: "n8n.webhook", label: "Secreto de webhook", hint: "Firma lo que n8n envía a Ágora." }
    ]
  },
  {
    id: "deploy",
    name: "Deploy",
    group: "Operación",
    summary: "Hook de Coolify, Vercel o un webhook propio.",
    fields: [
      { name: "deploy.hook_url", label: "URL del hook", hint: "HTTPS. Sin esta URL el deploy sigue simulado." },
      { name: "deploy.token", label: "Token", hint: "Opcional. Se manda como Bearer si el hook lo pide." }
    ]
  },
  {
    id: "ssh",
    name: "Servidor por SSH",
    group: "Operación",
    summary: "Lectura y comandos acotados en los hosts permitidos.",
    fields: [{ name: "ssh.private_key", label: "Clave privada", hint: "La identidad del servidor (known hosts) se configura en la sala.", multiline: true }]
  },
  {
    id: "whatsapp",
    name: "WhatsApp",
    group: "Comercial",
    summary: "Plantillas de WhatsApp Business (Cloud API).",
    fields: [
      { name: "whatsapp.credentials", label: "Credencial", hint: "JSON con accessToken, phoneNumberId y apiVersion.", multiline: true },
      { name: "whatsapp.webhook", label: "Secreto de webhook", hint: "Firma los avisos que Meta envía a Ágora." }
    ]
  },
  {
    id: "retell",
    name: "Retell",
    group: "Comercial",
    summary: "Llamadas de voz.",
    fields: [{ name: "retell.credentials", label: "Credencial", hint: "JSON con apiKey, fromNumber y agentId. La apiKey también firma los webhooks.", multiline: true }]
  },
  {
    id: "mailing",
    name: "Mailing",
    group: "Comercial",
    summary: "Envíos por una API tipo Brevo.",
    fields: [{ name: "mailing.credentials", label: "Credencial", hint: "JSON con apiKey, senderEmail, senderName y baseUrl.", multiline: true }]
  },
  {
    id: "odoo",
    name: "Odoo",
    group: "Comercial",
    summary: "Leads del CRM.",
    fields: [{ name: "odoo.credentials", label: "Credencial", hint: "JSON con url, db, login y apiKey.", multiline: true }]
  },
  {
    id: "meta",
    name: "Meta Ads",
    group: "Comercial",
    summary: "Borradores de campañas. Activar sigue pidiendo aprobación.",
    fields: [{ name: "meta.credentials", label: "Credencial", hint: "JSON con accessToken, adAccountId y pageId.", multiline: true }]
  },
  {
    id: "google-ads",
    name: "Google Ads",
    group: "Comercial",
    summary: "Borradores de campañas. Activar sigue pidiendo aprobación.",
    fields: [{ name: "google_ads.credentials", label: "Credencial", hint: "JSON con developerToken, clientId, clientSecret, refreshToken y customerId.", multiline: true }]
  },
  {
    id: "openai-ads",
    name: "OpenAI Ads",
    group: "Comercial",
    summary: "Campañas, métricas y Conversions API.",
    fields: [{ name: "openai_ads.credentials", label: "API key", hint: "API key de OpenAI Ads (o JSON con apiKey, accountId y pixelId).", multiline: false }]
  },
  {
    id: "ga4",
    name: "Google Analytics",
    group: "Comercial",
    summary: "Lectura de GA4.",
    fields: [{ name: "ga4.credentials", label: "Credencial", hint: "JSON con propertyId y accessToken.", multiline: true }]
  },
  {
    id: "typeform",
    name: "Typeform",
    group: "Comercial",
    summary: "Formularios que entran por webhook.",
    fields: [{ name: "typeform.webhook", label: "Secreto de webhook", hint: "Firma los envíos de Typeform." }]
  },
  {
    id: "deepgram",
    name: "Deepgram",
    group: "Reuniones",
    summary: "Transcripción de las reuniones.",
    fields: [{ name: "deepgram_api_key", label: "API key", hint: "Clave del proyecto de Deepgram." }]
  },
  {
    id: "elevenlabs",
    name: "ElevenLabs",
    group: "Reuniones",
    summary: "Voz de los agentes en Meet.",
    fields: [{ name: "elevenlabs_api_key", label: "API key", hint: "Clave de ElevenLabs." }]
  },
  {
    id: "cartesia",
    name: "Cartesia",
    group: "Reuniones",
    summary: "Voz alternativa para Meet.",
    fields: [{ name: "cartesia_api_key", label: "API key", hint: "Clave de Cartesia." }]
  },
  {
    id: "openai-voice",
    name: "OpenAI voz",
    group: "Reuniones",
    summary: "Voz de Meet cuando el proveedor es OpenAI. Los modelos de chat se cargan en Modelos.",
    fields: [{ name: "openai_api_key", label: "API key", hint: "Clave usada por el worker de voz." }]
  }
];

export function connectorState(saved: number): ConnectorState {
  return saved > 0 ? "conectado" : "sin-conectar";
}

export function assertCatalog(): void {
  const names = CONNECTOR_CATALOG.flatMap((item) => item.fields.map((field) => field.name));
  if (new Set(names).size !== names.length) throw new Error("Hay un secreto repetido en el catálogo de conectores.");
  for (const name of names) {
    if (!SECRET_NAME.test(name)) throw new Error(`Nombre de secreto inválido: ${name}`);
  }
}

assertCatalog();
