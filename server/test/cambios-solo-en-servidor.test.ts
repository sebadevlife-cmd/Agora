import { describe, expect, it } from "vitest";
import "../src/modules/always-on/tools.ts";
import "../src/modules/superadmin/tools.ts";
import { stripDsml } from "../src/modules/llm/gateway.ts";
import { getTool, defaultRequiresApproval } from "../src/modules/tools/registry.ts";

const schema = (id: string) => getTool(id)!.input;

describe("filtro de bloques DSML del gateway", () => {
  it("corta el bloque de marcado que algunos modelos dejan al final", () => {
    expect(stripDsml("Listo, ya está.\n<|DSML|invoke name=\"x\">\n<|DSML|parameter>a")).toBe("Listo, ya está.");
    expect(stripDsml("Texto útil <|DSML|tool_calls>resto\ncon\nlíneas")).toBe("Texto útil");
  });

  it("también reconoce las barras de ancho completo", () => {
    expect(stripDsml("Respuesta.\n<｜DSML｜invoke>…")).toBe("Respuesta.");
  });

  it("no toca un texto sin marcado", () => {
    expect(stripDsml("  Todo normal, con <b>html</b> y saltos.\n")).toBe("Todo normal, con <b>html</b> y saltos.");
    // Del marcado en adelante no se muestra nada: es resto de tool-call, no texto.
    expect(stripDsml("Antes del bloque <|DSML|invoke> resto")).toBe("Antes del bloque");
    expect(stripDsml("<|DSML|invoke> sin texto previo")).toBe("");
  });
});

describe("validación de entrada de admin.request_tool", () => {
  const parse = (value: unknown) => schema("admin.request_tool").safeParse(value);

  it("acepta un pedido completo y recorta espacios", () => {
    const parsed = parse({ toolId: "  web.search  ", reason: "  Necesito buscar precios  " });
    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual({ toolId: "web.search", reason: "Necesito buscar precios" });
  });

  it("rechaza toolId vacío o de un solo carácter", () => {
    expect(parse({ toolId: "", reason: "motivo válido" }).success).toBe(false);
    expect(parse({ toolId: "x", reason: "motivo válido" }).success).toBe(false);
    expect(parse({ toolId: "   ", reason: "motivo válido" }).success).toBe(false);
  });

  it("rechaza toolId demasiado largo y motivo vacío o larguísimo", () => {
    expect(parse({ toolId: "a".repeat(101), reason: "motivo válido" }).success).toBe(false);
    expect(parse({ toolId: "web.search", reason: "" }).success).toBe(false);
    expect(parse({ toolId: "web.search", reason: "   " }).success).toBe(false);
    expect(parse({ toolId: "web.search", reason: "a".repeat(1001) }).success).toBe(false);
    expect(parse({ toolId: "web.search" }).success).toBe(false);
  });

  it("no pide aprobación humana: sólo deja un pedido en la bandeja del Maestro", () => {
    expect(defaultRequiresApproval(getTool("admin.request_tool")!)).toBe(false);
  });
});

describe("validación de entrada de admin.room_dispatch", () => {
  const parse = (value: unknown) => schema("admin.room_dispatch").safeParse(value);

  it("acepta una sala sola o con mensaje y tareas", () => {
    expect(parse({ roomSlug: "marketing" }).success).toBe(true);
    expect(parse({
      roomSlug: " Marketing ",
      message: "Hola",
      projectTitle: "Campaña",
      tasks: [{ title: "Preparar piezas" }, { title: "Revisar copy", ownerName: "Teo" }]
    }).success).toBe(true);
  });

  it("rechaza sala vacía, mensaje gigante y más de 20 tareas", () => {
    expect(parse({ roomSlug: "" }).success).toBe(false);
    expect(parse({ roomSlug: "   " }).success).toBe(false);
    expect(parse({ roomSlug: "marketing", message: "a".repeat(8001) }).success).toBe(false);
    expect(parse({
      roomSlug: "marketing",
      tasks: Array.from({ length: 21 }, (_, index) => ({ title: `Tarea ${index}` }))
    }).success).toBe(false);
  });

  it("rechaza títulos de tarea cortos y tipos equivocados", () => {
    expect(parse({ roomSlug: "marketing", tasks: [{ title: "ab" }] }).success).toBe(false);
    expect(parse({ roomSlug: "marketing", tasks: "no es lista" }).success).toBe(false);
    expect(parse({ roomSlug: 42 }).success).toBe(false);
  });

  it("exige aprobación humana antes de escribir en otra sala", () => {
    const tool = getTool("admin.room_dispatch")!;
    expect(tool.risk).toBe("write");
    expect(defaultRequiresApproval(tool)).toBe(true);
  });
});
