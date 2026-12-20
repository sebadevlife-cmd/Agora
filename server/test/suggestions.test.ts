import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { raiseAlert } from "../src/modules/alerts/service.ts";
import { runtimeOf } from "../src/modules/jobs/runtime.ts";
import { createTestContext, type ApiClient, type TestContext } from "./helpers.ts";

let t: TestContext;
let seba: ApiClient;
let marketing: string;

interface Suggestion {
  label: string;
  kind: string;
  text?: string;
  workflowKey?: string;
  requiresInputs?: boolean;
  runId?: string;
}

const listOf = (res: { json(): any }): Suggestion[] => res.json().suggestions as Suggestion[];
const drain = () => runtimeOf(t.app.agora).queue.drain();

beforeAll(async () => {
  t = await createTestContext();
  seba = t.as(await t.login("seba"));
  marketing = t.seed.rooms.marketing!;
});
afterAll(async () => {
  await t.close();
});

describe("sugerencias de la sala", () => {
  it("en Marketing propone el catálogo del pack y dos workflows reales con su necesidad de datos", async () => {
    const res = await seba.get(`/rooms/${marketing}/suggestions`);
    expect(res.statusCode).toBe(200);
    const list = listOf(res);
    expect(list.map((item) => item.label)).toEqual([
      "Definir el ICP de ÁGORA",
      "Crear un reel o historia",
      "Reporte diario de marketing",
      "Calendario de contenidos mensual"
    ]);
    const messages = list.filter((item) => item.kind === "message");
    expect(messages.every((item) => typeof item.text === "string" && item.text.length > 0)).toBe(true);
    expect(list.find((item) => item.workflowKey === "daily_marketing_report")).toMatchObject({ kind: "workflow", requiresInputs: false });
    expect(list.find((item) => item.workflowKey === "content_calendar_monthly")).toMatchObject({ kind: "workflow", requiresInputs: true });
  });

  it("una sala sin pack propio recibe sólo mensajes del catálogo de marca", async () => {
    const marca = t.seed.rooms.marca!;
    const list = listOf(await seba.get(`/rooms/${marca}/suggestions`));
    expect(list.map((item) => item.label)).toEqual(["Revisar la guía de marca"]);
    expect(list.every((item) => item.kind === "message")).toBe(true);
  });

  it("pone primero los avisos abiertos y la mesa de trabajo, con tope de seis", async () => {
    const posted = await seba.post(`/rooms/${marketing}/messages`, {
      text: "Tarea: Revisar campañas de Meta - pendiente",
      idempotencyKey: "sug-task-1"
    });
    expect(posted.statusCode).toBe(201);
    await raiseAlert(t.db, {
      orgId: t.seed.orgId,
      roomId: marketing,
      kind: "missing_means",
      title: "Falta acceso a Typeform",
      needed: "Cargar la credencial de Typeform.",
      dedupeKey: "suggestions:typeform"
    });
    const list = listOf(await seba.get(`/rooms/${marketing}/suggestions`));
    expect(list).toHaveLength(6);
    expect(list[0]).toMatchObject({
      kind: "message",
      label: "Destrabar: Falta acceso a Typeform",
      text: "Destrabá el aviso «Falta acceso a Typeform». Cargar la credencial de Typeform."
    });
    expect(list[1]).toMatchObject({ kind: "message", label: "Seguir con: Revisar campañas de Meta" });
    expect(list[2]).toMatchObject({ kind: "message", label: "Mostrar avance del proyecto" });
    expect(list.find((item) => item.label === "Definir el ICP de ÁGORA")).toBeTruthy();
  });

  it("ofrece revisar una aprobación pendiente de un flujo de la sala", async () => {
    const forma = t.seed.rooms.forma!;
    const started = await seba.post(`/rooms/${forma}/workflows/revision-con-aprobacion/runs`, { inputs: { pedido: "Pasalo a verde" } });
    expect(started.statusCode).toBe(201);
    await drain();
    const list = listOf(await seba.get(`/rooms/${forma}/suggestions`));
    expect(list[0]).toMatchObject({ kind: "approval", workflowKey: "revision-con-aprobacion" });
    expect(list[0]!.label.startsWith("Revisar aprobación: ")).toBe(true);
    expect(typeof list[0]!.runId).toBe("string");
  });

  it("quien sólo mira la sala no recibe tarjetas accionables", async () => {
    const vale = t.seed.users.vale!;
    await t.db.query(
      "INSERT INTO room_membership (room_id, principal_type, principal_id, role) VALUES ($1, 'human', $2, 'viewer')",
      [marketing, vale]
    );
    const viewer = t.as(await t.login("vale"));
    const res = await viewer.get(`/rooms/${marketing}/suggestions`);
    expect(res.statusCode).toBe(200);
    expect(listOf(res)).toEqual([]);
  });

  it("una persona de otra organización no ve la sala", async () => {
    const ana = t.as(await t.login("ana"));
    expect((await ana.get(`/rooms/${marketing}/suggestions`)).statusCode).toBe(404);
  });
});
