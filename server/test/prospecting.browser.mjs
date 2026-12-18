import { createTestContext } from "./helpers.ts";
import assert from "node:assert/strict";
import { chromium } from "playwright";
if (process.env.TEST_DATABASE_URL) throw Error("Use an isolated in-memory test database");
process.env.AGENTS_AUTORUN = "false";
process.env.MARKETING_CONNECTORS_MODE = "auto";
const t = await createTestContext();
const { seedMarketing } = await import("../src/packs/marketing/seed.ts");
await seedMarketing(t.db, { ...t.seed, samples: false });
const { runtimeOf } = await import("../src/modules/jobs/runtime.ts");
const { vaultOf } = await import("../src/modules/vault/module.ts");
const rt = runtimeOf(t.app.agora);
const vault = vaultOf(rt);
rt.env.autorun = true;
await vault.put(t.db, t.actor("seba"), "gtm.hunter", "FAKE");
await vault.put(
  t.db,
  t.actor("seba"),
  "gtm.brevo",
  JSON.stringify({ apiKey: "FAKE", senderName: "Estudio", senderEmail: "equipo@example.org" }),
);
globalThis.fetch = async (input) => {
  const u = new URL(String(input));
  if (u.pathname.endsWith("/email-verifier"))
    return Response.json({ data: { email: u.searchParams.get("email"), status: "valid" } });
  throw Error("external provider blocked");
};
const url = await t.app.listen({ host: "127.0.0.1", port: 0 });
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
page.setDefaultTimeout(10000);
page.on("pageerror", (err) => console.log("error", err.message));
page.on("response", (r) => {
  if (r.status() >= 400 && r.url().includes("prospect")) console.log("HTTP", r.status(), r.url());
});
const $ = (s) => page.locator(s);
const act = async (action) =>
  await $("dialog.gt [data-gt=" + action + "]")
    .first()
    .click();
try {
  const cookie = await t.login("seba");
  await page.context().addCookies([{ name: "agora_session", value: cookie.split("=")[1], url }]);
  await page.goto(url + "/workspace.html");
  await $('[data-act=room][data-id="' + t.seed.rooms.marketing + '"]')
    .first()
    .evaluate((e) => e.click());
  await $("#gt-open").click();
  await act("sample");
  await $("form[data-form=create] button").click();
  await act("example");
  await $("form[data-form=import] button.primary").click();
  await $(".gt-person").first().waitFor();
  assert.equal(await $(".gt-person").count(), 3);
  await act("refresh");
  await page.waitForFunction(() => document.querySelector("dialog.gt")?.getAttribute("aria-busy") !== "true");
  await $("dialog.gt [name=subject]").fill("Mi prueba");
  await $("form[data-form=edit] button.primary").click();
  await page.getByText("Cambios guardados.").first().waitFor();
  await act("refresh");
  await page.waitForFunction(() => document.querySelector("dialog.gt")?.getAttribute("aria-busy") !== "true");
  if ((await $("dialog.gt [name=subject]").inputValue()) !== "Mi prueba") throw Error("save failed");
  await act("verify");
  await page.getByText("Verificado", { exact: true }).waitFor();
  await $("#gt-detail details summary").first().click();
  await $("form[data-form=approve] input[name=permission]").check();
  await $("form[data-form=approve] button").click();
  await page.getByText("Retirar de la cola").waitFor();
  await act("cancel");
  await page.getByText("Verificar con Hunter").first().waitFor();
  console.log("Pass: mock verification, approve queued item, cancel");
  await page.setViewportSize({ width: 390, height: 844 });
  assert(await $(".gt-content").evaluate((e) => e.scrollWidth === e.clientWidth));
  await $("#gt-detail details summary").last().click();
  await $("form[data-form=outcome] textarea").fill("Me interesa una demo");
  await $("form[data-form=outcome] button").click();
  await page.getByText("Resultado registrado · Con interés").waitFor();
  await $("[data-k=inbox]").click();
  await $(".gt-replies").waitFor();
  await $("[data-k=report]").click();
  assert.match(await $(".gt-stats").innerText(), /Con interés\s*1/);
  await $("[data-k=settings]").click();
  await $("form[data-form=settings] input[name=daily]").fill("8");
  await $("form[data-form=settings] button").click();
  await page.getByText("Campaña actualizada.").waitFor();
  const level = $("form[data-form=skills] select");
  assert.equal(await level.inputValue(), "0");
  await level.selectOption("3");
  await $("form[data-form=skills] input[name=hunterLimit]").fill("12");
  await $("form[data-form=skills] input[name=ramp]").check();
  await $("form[data-form=skills] button").click();
  await page.getByText("Permisos de especialistas actualizados.").waitFor();
  assert.equal(await level.inputValue(), "3");
  assert.equal(await $("form[data-form=skills] input[name=hunterLimit]").inputValue(), "12");
  assert.ok(await $("form[data-form=skills] input[name=ramp]").isChecked());
  assert(await $(".gt-content").evaluate((e) => e.scrollWidth === e.clientWidth));
  await $("[data-k=leads]").click();
  await $(".gt-person").nth(1).click();
  const response = page.waitForResponse((r) => r.url().endsWith("/gtm_prepare_lead/runs"));
  await act("prepare");
  assert.equal((await response).status(), 201);
  await rt.queue.drain();
  await page.getByText("Revisión terminada. Consultá la ficha y su historial.").waitFor();
  await page.getByText("Verificado", { exact: true }).waitFor();
  assert(await $(".gt-content").evaluate((e) => e.scrollWidth === e.clientWidth));
  console.log("Pass: mobile permissions and four-agent lead workflow");
  await act("close");
  await $("#gt-open").click();
  await $(".gt-person").first().waitFor();
  console.log("Pass: open, create, import, edit, refresh, replies, metrics, update settings, reopen");
} finally {
  await browser.close();
  await t.close();
}
