import { describe, expect, it } from "vitest";
import { defaultConfig } from "../src/modules/agents/config.ts";
import { rulesProvider } from "../src/modules/agents/models/rules.ts";
import { composeSystemPrompt } from "../src/modules/agents/runtime.ts";
import { acceptOfflineReply, chainCanSeeImages, userMessageContent, wroteSpanish } from "../src/modules/agents/turn-input.ts";

const CANNED = [
  "What do you need? I'll take it from there.",
  "I'm not sure about that one, sorry — I'd rather not guess. A quick search online will get you a solid answer.",
  "Go on - what's happening?"
];

describe("idioma del turno y adjuntos", () => {
  it("un mensaje en castellano no produce las respuestas enlatadas en inglés y el prompt pide el idioma de la persona", async () => {
    const config = defaultConfig(
      { id: "00000000-0000-4000-8000-000000000001", org_id: "org", slug: "teo", name: "Teo", role: "tecnología", department: "Tecnología" },
      "auto"
    );
    const prompt = composeSystemPrompt(config, []);
    expect(prompt).toMatch(/idioma del último mensaje/);
    expect(prompt).toMatch(/voseo/);
    expect(prompt).toMatch(/inglés/);
    expect(prompt).toMatch(/1200 caracteres/);
    expect(prompt).toMatch(/informe/);
    expect(wroteSpanish("como se soluciona?")).toBe(true);
    for (const line of CANNED) expect(acceptOfflineReply("como se soluciona?", line, false)).toBe(false);

    const reply = await rulesProvider.generate({
      model: "rules",
      temperature: 0,
      system: prompt,
      messages: [{ role: "user", content: "como se soluciona?" }],
      tools: [],
      hints: { agentName: "Teo", instruction: "como se soluciona?", attachments: [], artifact: null }
    }, {} as never);
    for (const line of CANNED) expect(reply.text.toLowerCase()).not.toContain(line.toLowerCase());
    expect(reply.text).not.toMatch(/rather not guess|what's happening|take it from there/i);
  });

  it("un mensaje con imagen entra en el pedido y no lo contesta el fallback en inglés", () => {
    expect(chainCanSeeImages(["gemini/gemini-3.5-flash-lite"])).toBe(true);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const content = userMessageContent("revisa esto", [{ name: "captura.png", mimeType: "image/png", bytes: png }], true);
    expect(Array.isArray(content)).toBe(true);
    const parts = content as Array<{ type: string; data?: string; mediaType?: string }>;
    expect(parts.some((part) => part.type === "image" && part.mediaType === "image/png" && part.data === png.toString("base64"))).toBe(true);
    expect(acceptOfflineReply("revisa esto", "Go on - what's happening?", true)).toBe(false);
    expect(acceptOfflineReply("revisa esto", "I'd rather not guess", true)).toBe(false);

    const blind = userMessageContent("revisa esto", [{ name: "captura.png", mimeType: "image/png", bytes: png }], false) as Array<{ type: string; text?: string }>;
    expect(blind.some((part) => part.type === "image")).toBe(false);
    expect(blind.map((part) => part.text ?? "").join("\n")).toMatch(/no recibe imágenes/);
  });
});
