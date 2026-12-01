import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { canReply, contactLabel, opacify } from "../src/modules/whatsapp/opacify.ts";
import { fillLeadMessage, parseLeadList } from "../src/modules/whatsapp/service.ts";
import { createTestContext, type TestContext } from "./helpers.ts";

let t: TestContext;

beforeAll(async () => {
  t = await createTestContext();
}, 60_000);
afterAll(async () => {
  await t.close();
});

describe("comunicador de WhatsApp", () => {
  it("opaca teléfono y correo antes de que el texto quede visible", () => {
    const hidden = opacify("Hola, soy Ana. Mi celu es +54 11 5555-1234 y el mail ana@estudio.test");
    expect(hidden.text).not.toContain("5555");
    expect(hidden.text).not.toContain("ana@estudio.test");
    expect(hidden.text).toContain("⟦teléfono⟧");
    expect(hidden.text).toContain("⟦correo⟧");
    expect(hidden.redactions).toBe(2);
    expect(contactLabel("Ana Ruiz", "+541155551234")).toBe("Ana Ruiz ···1234");
  });

  it("no responde en frío y sí responde a quien ya escribió", () => {
    const now = new Date("2026-11-30T18:00:00Z");
    expect(canReply({ hasInbound: false, lastOutboundAt: null, now, text: "hola" }).ok).toBe(false);
    expect(canReply({ hasInbound: true, lastOutboundAt: new Date(now.getTime() - 1000), now, text: "hola" }).ok).toBe(false);
    expect(canReply({ hasInbound: true, lastOutboundAt: new Date(now.getTime() - 4000), now, text: "hola" }).ok).toBe(true);
  });

  it("recibe un mensaje sin guardar el teléfono y deja responder", async () => {
    const seba = t.as(await t.login("seba"));
    const roomId = t.seed.rooms.tecnologia!;
    const inbound = await seba.post(`/rooms/${roomId}/whatsapp/inbound`, {
      from: "+54 11 5555 1234",
      name: "Ana Ruiz",
      text: "Escribinme a ana@estudio.test o al +54 11 5555 1234"
    });
    expect(inbound.statusCode).toBe(201);
    const received = inbound.json().message;
    expect(received.text).not.toMatch(/5555|ana@estudio/);
    expect(received.contactLabel).toBe("Ana Ruiz ···1234");
    expect(received.name).toBe("Ana Ruiz");
    expect(received.phone).toBe("");
    expect(received.card).toMatchObject({ type: "a2ui.card", surface: "whatsapp", direction: "in" });

    const cold = await seba.post(`/rooms/${roomId}/whatsapp/reply`, { contactKey: "no-existe-contacto", text: "hola" });
    expect(cold.statusCode).toBe(400);

    const reply = await seba.post(`/rooms/${roomId}/whatsapp/reply`, { contactKey: received.contactKey, text: "Recibido, lo vemos en la sala." });
    expect(reply.statusCode).toBe(201);
    expect(reply.json().message.direction).toBe("out");

    const listed = await seba.get(`/rooms/${roomId}/whatsapp`);
    expect(listed.statusCode).toBe(200);
    expect(listed.json().messages).toHaveLength(2);
    expect(JSON.stringify(listed.json())).not.toContain("55551234");
  });

  it("lee una lista de leads y arma el mensaje con el nombre y el curso", () => {
    const parsed = parseLeadList("teléfono,nombre,curso\n+34 611 000 111, Ana Ruiz, Diseño de interiores\nno-es-un-teléfono\n34611000222;Luis;Fotografía");
    expect(parsed.skipped).toBe(1);
    expect(parsed.leads).toEqual([
      { phone: "34611000111", name: "Ana Ruiz", course: "Diseño de interiores" },
      { phone: "34611000222", name: "Luis", course: "Fotografía" }
    ]);
    expect(fillLeadMessage("Hola {nombre}, retomamos {curso}.", parsed.leads[0]!)).toBe("Hola Ana Ruiz, retomamos Diseño de interiores.");
  });

  it("empieza desconectado, sin código, hasta que alguien pulsa conectar", async () => {
    const seba = t.as(await t.login("seba"));
    const roomId = t.seed.rooms.tecnologia!;
    const link = await seba.get(`/rooms/${roomId}/whatsapp/link`);
    expect(link.statusCode).toBe(200);
    expect(link.json()).toMatchObject({ status: "disconnected", saved: false });
    expect(link.json().qr).toBeUndefined();
  });
});
