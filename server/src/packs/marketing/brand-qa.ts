import { z } from "zod";
import type { Queryable } from "../../lib/db.ts";
import type { Actor } from "../../lib/principal.ts";
import { registerTool } from "../../modules/packs/index.ts";
import { getSoul } from "../../modules/soul/service.ts";

/**
 * Auditoría de marca determinista: nada tiene que «parecer IA». Puntúa el copy contra el
 * Soul de la sala (voz, barra de calidad) y el conocimiento de marca del agente (líneas
 * «Evitar: ...» o «No usar: ...» de la guía de voz o el brand book).
 */

export interface BrandIssue {
  code: string;
  severity: "minor" | "major" | "blocker";
  message: string;
  excerpt?: string;
}

export interface BrandReview {
  score: number;
  passed: boolean;
  threshold: number;
  issues: BrandIssue[];
  checklist: string[];
  voice: string;
  suggestions: string[];
}

const AI_TELLS: Array<[RegExp, string]> = [
  [/en el mundo (actual|de hoy)/i, "«En el mundo actual»"],
  [/en la era (digital|moderna)/i, "«En la era digital»"],
  [/no es (solo|sólo) (un|una)\b/i, "«No es solo un...»"],
  [/m[aá]s que (un|una) (simple|mero)/i, "«Más que un simple...»"],
  [/\bsum[eé]rg(e|i)te\b/i, "«Sumergite/Sumérgete»"],
  [/\bdesbloque(a|á)\b/i, "«Desbloquea»"],
  [/al siguiente nivel/i, "«Al siguiente nivel»"],
  [/\brevoluciona(r|rá)?\b/i, "«Revolucionar»"],
  [/imagin(a|á) un mundo/i, "«Imaginá un mundo»"],
  [/\ben resumen\b/i, "«En resumen»"],
  [/cabe destacar/i, "«Cabe destacar»"],
  [/sin lugar a dudas/i, "«Sin lugar a dudas»"],
  [/experiencia (única|inigualable)/i, "«Experiencia única»"],
  [/potenci(a|á) tu/i, "«Potenciá tu...»"],
  [/\btransform(a|á) tu (vida|negocio|futuro)/i, "«Transformá tu vida»"],
  [/\bgame[- ]?changer\b/i, "«Game changer»"],
  [/descubr(e|í) (el|la|los|las|c[oó]mo)/i, "«Descubrí cómo...»"]
];

// «tu» posesivo también es voseo: sólo cuenta «tú» con tilde y los imperativos/presentes de tuteo.
const TUTEO = /(?<![\p{L}])(tú|puedes|quieres|tienes|sabes|descubre|aprovecha|únete|unete|regístrate|registrate|inscríbete|inscribete|escríbenos|escribenos|disfruta|haz clic)(?![\p{L}])/giu;
const HYPE = /(?<![\p{L}])(el mejor|la mejor|incre[ií]ble|revolucionari[oa]|garantizad[oa]|100 ?%|imperdible|[uú]nic[oa] en el mundo)(?![\p{L}])/giu;
const CTA = /(?<![\p{L}])(inscribite|anotate|escribinos|reservá|pedí|conocé|sumate|probá|descargá|agendá|llamanos|empezá|comprá|solicitá|hablemos|consultá|mirá)(?![\p{L}])/iu;
const EMOJI = /\p{Extended_Pictographic}/gu;

const fold = (text: string) => text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

export function bannedTerms(knowledge: unknown): string[] {
  const items = Array.isArray(knowledge) ? (knowledge as Array<{ content?: string }>) : [];
  const terms: string[] = [];
  for (const item of items) {
    for (const match of (item.content ?? "").matchAll(/^\s*[-*]?\s*(?:no usar|evitar|prohibido|palabras prohibidas)\s*:\s*(.+)$/gim)) {
      terms.push(...match[1]!.split(/[,;]/).map((term) => term.trim().replace(/^[«"']|[»"']$/g, "")).filter((term) => term.length >= 3));
    }
  }
  return [...new Set(terms)];
}

export function reviewCopy(
  text: string,
  options: { voice?: string; principles?: string[]; qualityBar?: string[]; banned?: string[]; channel?: string; threshold?: number; headline?: string }
): BrandReview {
  const issues: BrandIssue[] = [];
  let score = 100;
  const hit = (issue: BrandIssue, cost: number) => {
    issues.push(issue);
    score -= cost;
  };
  const voice = options.voice ?? "";
  const soulText = fold(`${voice} ${(options.principles ?? []).join(" ")}`);

  for (const [pattern, label] of AI_TELLS) {
    const match = text.match(pattern);
    if (match) hit({ code: "ai_cliche", severity: "major", message: `Suena a texto generado: ${label}.`, excerpt: match[0] }, 8);
  }
  const dashes = (text.match(/—/g) ?? []).length;
  if (dashes > 2) hit({ code: "ai_dashes", severity: "minor", message: `Demasiadas rayas (—): ${dashes}. Cortá en frases.` }, 4);
  const emojis = (text.match(EMOJI) ?? []).length;
  if (emojis > 3) hit({ code: "emoji_overuse", severity: "minor", message: `${emojis} emojis: usá uno como máximo por pieza.` }, 4);
  const bangs = (text.match(/!/g) ?? []).length;
  if (bangs > 2) hit({ code: "exclamations", severity: "minor", message: `${bangs} signos de exclamación: bajá el tono.` }, 3);
  const hashtags = (text.match(/#\p{L}+/gu) ?? []).length;
  if (hashtags > 5) hit({ code: "hashtags", severity: "minor", message: `${hashtags} hashtags: con 3 alcanza.` }, 3);

  if (soulText.includes("voseo") || soulText.includes("rioplatense")) {
    const tuteo = [...new Set((text.match(TUTEO) ?? []).map((word) => word.toLowerCase()))];
    if (tuteo.length) {
      hit({ code: "tuteo", severity: "major", message: `La voz es con voseo y el copy tutea: ${tuteo.join(", ")}.`, excerpt: tuteo[0] }, Math.min(24, 8 * tuteo.length));
    }
  }
  const hype = [...new Set((text.match(HYPE) ?? []).map((word) => word.toLowerCase()))];
  if (hype.length) {
    const strict = soulText.includes("superlativ") || soulText.includes("clickbait") || soulText.includes("estridente");
    hit({ code: "hype", severity: strict ? "major" : "minor", message: `Promesas o superlativos: ${hype.join(", ")}.` }, (strict ? 7 : 4) * hype.length);
  }
  for (const term of options.banned ?? []) {
    if (fold(text).includes(fold(term))) hit({ code: "banned_term", severity: "blocker", message: `Usa un término que la guía de marca prohíbe: «${term}».`, excerpt: term }, 12);
  }
  if (!CTA.test(text)) hit({ code: "no_cta", severity: "minor", message: "No hay un llamado a la acción claro (en voseo)." }, 5);
  const headline = options.headline ?? text.split(/\n/)[0] ?? "";
  if ((options.channel === "meta" || options.channel === "google") && headline.length > 40) {
    hit({ code: "headline_length", severity: "minor", message: `El titular tiene ${headline.length} caracteres; para ${options.channel} conviene ≤ 40.` }, 4);
  }
  if (options.channel === "whatsapp" && text.length > 1024) hit({ code: "too_long", severity: "major", message: "Supera los 1024 caracteres de un mensaje de WhatsApp." }, 10);

  score = Math.max(0, Math.min(100, score));
  const threshold = options.threshold ?? 75;
  const suggestions = [
    ...(issues.some((i) => i.code === "tuteo") ? ["Pasá los verbos a voseo: «inscribite», «conocé», «escribinos»."] : []),
    ...(issues.some((i) => i.code === "ai_cliche") ? ["Reemplazá las fórmulas genéricas por un dato o un beneficio concreto del público."] : []),
    ...(issues.some((i) => i.code === "hype") ? ["Cambiá el superlativo por una prueba (cifra, testimonio, garantía real)."] : []),
    ...(issues.some((i) => i.code === "no_cta") ? ["Cerrá con una sola acción concreta."] : [])
  ];
  return {
    score,
    passed: score >= threshold && !issues.some((issue) => issue.severity === "blocker"),
    threshold,
    issues,
    checklist: options.qualityBar ?? [],
    voice,
    suggestions
  };
}

export async function soulForReview(q: Queryable, actor: Actor, roomId: string) {
  const soul = await getSoul(q, actor, roomId);
  const fields = (soul.fields ?? {}) as { voice?: string; principles?: string[]; qualityBar?: string[] };
  return { voice: `${fields.voice ?? ""} ${soul.markdown.includes("voseo") ? "voseo" : ""}`.trim(), principles: fields.principles ?? [], qualityBar: fields.qualityBar ?? [] };
}

registerTool({
  id: "brand_qa.review",
  name: "Auditoría de marca",
  description: "Puntúa un copy o creatividad (0–100) contra la voz del Soul de la sala y la guía de marca: detecta frases que «suenan a IA», tuteo, superlativos, términos prohibidos y falta de CTA.",
  category: "marketing",
  risk: "read",
  input: z.object({
    text: z.string().trim().min(1).max(20_000),
    headline: z.string().max(300).optional(),
    channel: z.enum(["meta", "google", "linkedin", "email", "whatsapp", "organic", "web", "seo"]).optional(),
    threshold: z.number().int().min(0).max(100).optional()
  }),
  async handler(input, ctx) {
    const soul = await soulForReview(ctx.db, ctx.actor, ctx.roomId);
    const configThreshold = typeof ctx.config.threshold === "number" ? ctx.config.threshold : undefined;
    const review = reviewCopy(input.text, {
      ...soul,
      banned: [...bannedTerms(ctx.agentConfig?.knowledge), ...(Array.isArray(ctx.config.banned) ? (ctx.config.banned as string[]) : [])],
      channel: input.channel,
      headline: input.headline,
      threshold: input.threshold ?? configThreshold
    });
    return {
      data: review,
      summary: `Auditoría de marca: ${review.score}/100 (${review.passed ? "aprobada" : "a corregir"}, ${review.issues.length} observación(es)).`
    };
  }
});
