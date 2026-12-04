import { describe, expect, it } from "vitest";
import { agentForSkill, humanCommitment, isCoordinatorRole, isPlaceholderPart, namedProjects, projectRemoval, serverReadEvidence, skillFor, surveyTaskTitle, taskOwner, taskStem } from "../src/modules/desk/ownership.ts";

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

  it("reparte las tareas técnicas entre full stack y DevOps", () => {
    const fede = { id: "fede", slug: "fede", name: "Fede", role: "Full stack y backend" };
    const dani = { id: "dani", slug: "dani", name: "Dani", role: "DevOps e infraestructura" };
    const team = [dani, fede];
    expect(skillFor("Implementar el worker de recordatorios sobre Postgres")).toBe("tecnico");
    expect(skillFor("Rediseñar el encabezado en tres niveles")).toBe("tecnico");
    expect(skillFor("Ejecutar pruebas unitarias y de integración del servidor")).toBe("tecnico");
    expect(skillFor("Configurar la conexión en vivo con GitHub")).toBe("infra");
    expect(agentForSkill(team, "tecnico")?.slug).toBe("fede");
    expect(agentForSkill(team, "infra")?.slug).toBe("dani");
    expect(skillFor("Validar traslado de ficha de prueba")).toBeNull();
  });

  it("una tarea sin especialista queda a cargo de quien la escribió o del coordinador", () => {
    const agentCoordinator = { coordinator_type: "agent" as const, coordinator_id: "ines" };
    const humanCoordinator = { coordinator_type: "human" as const, coordinator_id: "seba" };
    expect(taskOwner(facundo, { type: "agent", id: "ines" }, agentCoordinator)).toEqual({ type: "agent", id: "facundo" });
    expect(taskOwner(null, { type: "agent", id: "tomas" }, agentCoordinator)).toEqual({ type: "agent", id: "tomas" });
    expect(taskOwner(null, { type: "human", id: "seba" }, agentCoordinator)).toEqual({ type: "agent", id: "ines" });
    expect(taskOwner(null, { type: "human", id: "seba" }, humanCoordinator)).toBeNull();
  });

  it("abre una ficha por cada proyecto nombrado en una lista", () => {
    expect(namedProjects(`Tenemos dos proyectos activos en este momento.
Por un lado está el proyecto de producción de los videos para la campaña de adquisición, enfocado en armar las piezas.
Por el otro está el proyecto de automatización y mensajería por WhatsApp, que abarca la API.`)).toEqual([
      "Producción de los videos para la campaña de adquisición",
      "Automatización y mensajería por WhatsApp"
    ]);
    expect(namedProjects("El proyecto de la sala sigue igual.")).toEqual([]);
    expect(namedProjects("Proyecto: Registro del número de Claudia en Meta")).toEqual(["Registro del número de Claudia en Meta"]);
    expect(namedProjects("Proyecto: Video o nos enfocamos en cerrar esto de WhatsApp?")).toEqual([]);
  });

  it("entiende cuándo una persona pide borrar un proyecto", () => {
    expect(projectRemoval("borremos este proyecto")).toBe("active");
    expect(projectRemoval("borremos el proyecto de videos")).toBe("videos");
    expect(projectRemoval("Ya saqué el proyecto de videos de la mesa.")).toBe("videos");
    expect(projectRemoval("dame la lista de proyectos")).toBeNull();
  });

  it("no cierra un relevamiento de servidor sin la salida de la lectura", () => {
    expect(surveyTaskTitle("Relevamiento del entorno de Moodle")).toBe(true);
    expect(surveyTaskTitle("Versión de PHP del servidor")).toBe(true);
    expect(surveyTaskTitle("Servicio de diseño")).toBe(false);
    expect(serverReadEvidence("ops.server_read survey: código 0. PHP 8.2.12")).toBe(true);
    expect(serverReadEvidence("confirmado, quedó listo")).toBe(false);
    expect(isPlaceholderPart("lo que falta")).toBe(true);
    expect(isPlaceholderPart("Configurar el secreto ANTHROPIC_API_KEY")).toBe(false);
  });

  it("usa el mismo tallo aunque cambie el estado", () => {
    expect(taskStem("Enviar WhatsApp — pendiente")).toBe(taskStem("Enviar WhatsApp — listo"));
  });
});
