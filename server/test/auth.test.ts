import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.ts";
import { createTestContext, TEST_PASSWORD, type TestContext } from "./helpers.ts";

let t: TestContext;
beforeAll(async () => {
  t = await createTestContext();
});
afterAll(() => t.close());

describe("auth", () => {
  it("inicia sesión con correo y contraseña y deja una cookie httpOnly", async () => {
    const res = await t.app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { email: "SEBA@estudionorte.test", password: TEST_PASSWORD }
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().user).toMatchObject({ name: "Seba", orgRole: "admin" });
    const cookie = res.cookies.find((c) => c.name === "agora_session");
    expect(cookie?.httpOnly).toBe(true);
    expect(cookie?.sameSite).toBe("Lax");

    const me = await t.as(`agora_session=${cookie!.value}`).get("/auth/me");
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({
      user: { email: "seba@estudionorte.test" },
      organization: { slug: "estudio-norte" },
      principal: { type: "human", id: t.seed.users.seba }
    });
  });

  it("rechaza una contraseña incorrecta con un mensaje genérico", async () => {
    const res = await t.app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { email: "seba@estudionorte.test", password: "otra-clave" }
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.message).toBe("El correo o la contraseña no coinciden.");

    const unknown = await t.app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { email: "nadie@estudionorte.test", password: "otra-clave" }
    });
    expect(unknown.statusCode).toBe(401);
    expect(unknown.json().error.message).toBe(res.json().error.message);
  });

  it("exige sesión en las rutas protegidas", async () => {
    const res = await t.app.inject({ method: "GET", url: "/api/v1/rooms" });
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toMatchObject({ code: "unauthorized", message: "Iniciá sesión para continuar." });
    const forged = await t.as("agora_session=inventada").get("/rooms");
    expect(forged.statusCode).toBe(401);
  });

  it("cerrar sesión invalida la cookie en el servidor", async () => {
    const cookie = await t.login("julia");
    expect((await t.as(cookie).get("/auth/me")).statusCode).toBe(200);
    const out = await t.as(cookie).post("/auth/logout");
    expect(out.statusCode).toBe(204);
    expect((await t.as(cookie).get("/auth/me")).statusCode).toBe(401);
  });

  it("valida el cuerpo con mensajes en castellano", async () => {
    const res = await t.app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { email: "no-es-correo" } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatchObject({ code: "validation_error", message: "Revisá los datos enviados." });
  });

  it("el acceso de desarrollo no existe cuando está deshabilitado", async () => {
    const app = await buildApp({ config: { ...t.config, devLogin: false }, db: t.db });
    try {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/auth/dev-login",
        payload: { email: "seba@estudionorte.test" }
      });
      expect(res.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});
