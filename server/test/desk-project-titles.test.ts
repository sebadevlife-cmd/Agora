import { describe, expect, it } from "vitest";
import { namedProjects, validProjectTitle } from "../src/modules/desk/ownership.ts";

describe("títulos de proyecto desde los mensajes", () => {
  it("rechaza una ruta de archivo", () => {
    expect(namedProjects("Proyecto: /home/agentitos/navidad-release-20261126-r1")).toEqual([]);
    expect(namedProjects("proyectos de /data/agora-produccion")).toEqual([]);
    expect(namedProjects("Proyecto: ~/release-20261126-r1")).toEqual([]);
    expect(validProjectTitle("../src/modulos/desk")).toBe(false);
  });

  it("rechaza una frase que termina en dos puntos", () => {
    expect(namedProjects("Proyecto: Forma ordenada:")).toEqual([]);
    expect(validProjectTitle("Forma ordenada:")).toBe(false);
  });

  it("rechaza un pedido entre paréntesis", () => {
    expect(namedProjects("Proyecto: Relevar el entorno actual de Moodle (servidor, base de datos y versión de PHP)")).toEqual([]);
  });

  it("acepta un nombre de proyecto real", () => {
    expect(namedProjects("Proyecto: Plataforma de turnos para clínicas")).toEqual(["Plataforma de turnos para clínicas"]);
    expect(validProjectTitle("Plataforma de turnos para clínicas")).toBe(true);
  });
});
