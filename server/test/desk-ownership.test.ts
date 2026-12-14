import { describe, expect, it } from "vitest";
import { agentForSkill, humanCommitment, isCoordinatorRole, skillFor, taskStem } from "../src/modules/desk/ownership.ts";

const tomas = { id: "tomas", slug: "tomas", name: "Tomás", role: "Automatización de marketing" };
const facundo = { id: "facundo", slug: "facundo", name: "Facundo", role: "Edición de video" };
const ines = { id: "ines", slug: "ines", name: "Inés", role: "Coordinación de marketing" };

describe("responsable de la mesa", () => {
  it("anota lo que la persona declara que va a hacer", () => {
    expect(humanCommitment("yo buscaré los limones")).toBe("buscaré los limones");
    expect(humanCommitment("Me encargo de la prueba de WhatsApp")).toBe("la prueba de WhatsApp");
    expect(humanCommitment("Tarea: enviar el mensaje — pendiente")).toBeNull();
  });

  it("asigna la skill al especialista y no se la queda el coordinador", () => {
    expect(skillFor("Enviar el mensaje de prueba por WhatsApp")).toBe("whatsapp");
    expect(skillFor("Montar el reel con subtítulos")).toBe("video");
    expect(agentForSkill([ines, facundo, tomas], "video")?.slug).toBe("facundo");
    expect(agentForSkill([ines, facundo, tomas], "whatsapp")?.slug).toBe("tomas");
    expect(isCoordinatorRole(ines)).toBe(true);
    expect(isCoordinatorRole(facundo)).toBe(false);
    expect(isCoordinatorRole({ slug: "malena", role: "Diseño gráfico y dirección de arte" })).toBe(false);
    expect(isCoordinatorRole({ slug: "nico", role: "Estrategia" })).toBe(true);
  });

  it("usa el mismo tallo aunque cambie el estado", () => {
    expect(taskStem("Enviar WhatsApp — pendiente")).toBe(taskStem("Enviar WhatsApp — listo"));
  });
});
