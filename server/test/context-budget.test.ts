import { describe, expect, it } from "vitest";
import {
  CONTEXT_LIMITS, clipText, estimateTokens, historyChars, pruneHistory, pruneSections, sectionsChars, toolContent
} from "../src/modules/agents/context-budget.ts";
import type { ChatMessage } from "../src/modules/llm/types.ts";

const rows = Array.from({ length: 320 }, (_, index) => ({
  id: `task-${index}`, title: `Tarea ${index} de campaña`, owner: "Nico", status: "en curso",
  notes: "Detalle repetido de seguimiento para el equipo. ".repeat(10)
}));
const bigToolResult = { ok: true, data: { tasks: rows } };

function rawHistory() {
  const messages: ChatMessage[] = [
    { role: "user", content: "Revisá las tareas de la mesa y armá un resumen del estado." }
  ];
  for (let round = 0; round < 4; round += 1) {
    const call = { id: `call_${round}`, name: "desk.find_tasks", args: { query: "campaña" } };
    messages.push({ role: "assistant", content: "", toolCalls: [call] });
    messages.push({ role: "tool", toolCallId: call.id, name: call.name, content: JSON.stringify(bigToolResult) });
  }
  messages.push({ role: "assistant", content: "Hay 320 tareas en curso; la mayoría sin responsable." });
  return messages;
}

describe("presupuesto de contexto", () => {
  it("recorta texto por cabeza o por cola y marca lo omitido", () => {
    const head = clipText("abcdefghij".repeat(50), 120);
    expect(head.clipped).toBe(true);
    expect(head.text.length).toBeLessThanOrEqual(120);
    expect(head.text.startsWith("abcdefghij")).toBe(true);
    expect(head.text).toContain("caracteres omitidos");

    const tail = clipText("0123456789".repeat(50), 120, { keep: "tail" });
    expect(tail.text.length).toBeLessThanOrEqual(120);
    expect(tail.text.endsWith("0123456789")).toBe(true);
    expect(tail.text).toContain("omitidos al inicio");
    expect(clipText("corto", 120)).toMatchObject({ text: "corto", clipped: false, omitted: 0 });
  });

  it("acota el resultado de una herramienta sin perder el inicio", () => {
    const raw = JSON.stringify(bigToolResult);
    const clipped = toolContent(bigToolResult);
    expect(clipped.length).toBeLessThanOrEqual(CONTEXT_LIMITS.toolResultChars);
    expect(clipped).toContain('"ok":true');
    expect(clipped).toContain("caracteres omitidos");
    expect(raw.length).toBeGreaterThan(clipped.length * 10);
  });

  it("poda el historial y conserva el pedido, el cierre y las herramientas recientes", () => {
    const original = rawHistory();
    const after = pruneHistory(original.map((message) => message.role === "tool" && typeof message.content === "string"
      ? { ...message, content: toolContent(message.content) }
      : message));
    expect(after).toHaveLength(original.length);
    expect(after[0]).toMatchObject({ role: "user", content: original[0]!.content });
    expect(after.at(-1)).toMatchObject({ role: "assistant", content: original.at(-1)!.content });
    const tools = after.filter((message) => message.role === "tool");
    expect(tools).toHaveLength(4);
    expect(tools.at(-1)!.content).toContain('"ok":true');
    expect(tools[0]!.content).toContain("caracteres omitidos");
    expect(historyChars(after)).toBeLessThanOrEqual(CONTEXT_LIMITS.historyChars);

    const tight = pruneHistory(after, { maxChars: 6_000 });
    const tightTools = tight.filter((message) => message.role === "tool");
    expect(tightTools[0]!.content).toContain("Resultado anterior omitido");
    expect(tightTools.at(-1)!.content).toContain('"ok":true');
    expect(historyChars(tight)).toBeLessThanOrEqual(6_000);
    for (const message of after) {
      if (message.role !== "assistant" || !("toolCalls" in message) || !message.toolCalls?.length) continue;
      expect(message.toolCalls[0]?.id).toBeDefined();
    }
  });

  it("poda secciones grandes y conserva el final de la conversación", () => {
    const sections = [
      { key: "room", content: "Sala de fotografía." },
      { key: "artifact", content: JSON.stringify({ plan: "detalle ".repeat(1500) }) },
      { key: "messages", content: Array.from({ length: 24 }, (_, i) => `Persona ${i}: mensaje ${i} ${"texto ".repeat(120)}`).join("\n") },
      { key: "knowledge", content: Array.from({ length: 5 }, (_, i) => `- Doc ${i}: ${"contenido ".repeat(400)}`).join("\n") },
      { key: "soul", content: "Voz y reglas de la sala. ".repeat(400) }
    ];
    const after = pruneSections(sections);
    expect(after.every((section) => section.content.length <= CONTEXT_LIMITS.sectionChars)).toBe(true);
    expect(sectionsChars(after)).toBeLessThanOrEqual(CONTEXT_LIMITS.sectionsTotalChars);
    expect(after.find((section) => section.key === "room")!.content).toBe("Sala de fotografía.");
    const messages = after.find((section) => section.key === "messages")!.content;
    expect(messages).toContain("Persona 23: mensaje 23");
    expect(messages).toContain("omitidos al inicio");
    expect(after.find((section) => section.key === "messages")!.key).toBe("messages");
  });

  it("banco antes/después: mide caracteres y tokens estimados", () => {
    const beforeHistory = rawHistory();
    const afterHistory = pruneHistory(beforeHistory.map((message) => message.role === "tool" && typeof message.content === "string"
      ? { ...message, content: toolContent(message.content) }
      : message));
    const sectionsBefore = [
      { key: "artifact", content: JSON.stringify({ plan: "detalle ".repeat(1500) }) },
      { key: "messages", content: Array.from({ length: 24 }, (_, i) => `Persona ${i}: mensaje ${i} ${"texto ".repeat(120)}`).join("\n") },
      { key: "knowledge", content: Array.from({ length: 5 }, (_, i) => `- Doc ${i}: ${"contenido ".repeat(400)}`).join("\n") },
      { key: "soul", content: "Voz y reglas de la sala. ".repeat(400) }
    ];
    const sectionsAfter = pruneSections(sectionsBefore);
    const historyBefore = historyChars(beforeHistory);
    const historyAfter = historyChars(afterHistory);
    const contextBefore = sectionsChars(sectionsBefore);
    const contextAfter = sectionsChars(sectionsAfter);
    const rowsScore = [
      ["escenario", "antes (chars)", "después (chars)", "ahorro", "tokens antes->después"],
      ["historial con 4 herramientas", String(historyBefore), String(historyAfter),
        `${Math.round((1 - historyAfter / historyBefore) * 100)}%`, `${estimateTokens(historyBefore)} -> ${estimateTokens(historyAfter)}`],
      ["secciones de contexto", String(contextBefore), String(contextAfter),
        `${Math.round((1 - contextAfter / contextBefore) * 100)}%`, `${estimateTokens(contextBefore)} -> ${estimateTokens(contextAfter)}`]
    ].map((row) => row.join(" | "));
    console.log("\n" + rowsScore.join("\n"));

    expect(historyAfter).toBeLessThan(historyBefore * 0.3);
    expect(contextAfter).toBeLessThan(contextBefore * 0.4);
    expect(estimateTokens(historyAfter)).toBeLessThan(estimateTokens(historyBefore));
  });
});
