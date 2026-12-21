
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { createServer } = require("node:net");
const { resolve } = require("node:path");
const { after, before, test } = require("node:test");
const { chromium } = require("playwright");

let browser, server, origin;

before(async () => {
  const available = createServer();
  await new Promise((ok, fail) => {
    available.once("error", fail);
    available.listen(0, "127.0.0.1", ok);
  });
  const { port } = available.address();
  await new Promise(ok => available.close(ok));
  origin = "http://127.0.0.1:" + port;
  server = spawn(process.execPath, ["servir.mjs"], {
    cwd: resolve(__dirname, ".."), env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "pipe", "inherit"]
  });
  await new Promise((ok, fail) => {
    server.stdout.once("data", ok);
    server.once("error", fail);
    server.once("exit", code => fail(new Error("No arrancó servir.mjs (" + code + ")")));
  });
  browser = await chromium.launch({
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
    args: ["--no-sandbox"]
  });
});

after(async () => {
  try { await browser?.close(); } finally { server?.kill(); }
});

async function fixture(t, options = {}) {
  const page = await browser.newPage({ viewport: options.viewport ?? { width: 1440, height: 900 } });
  page.setDefaultTimeout(5000);
  t.after(() => page.close());
  const state = { thread: [], wakes: options.wakes || [], posts: [], wakeReads: 0 };
  const room = { id: "room-test", kind: "project", name: "Sala de prueba" };
  const user = { id: "owner", name: "Persona de prueba" };
  const ok = (route, json) => route.fulfill({ json });
  const fail = (route, status, code, message) => route.fulfill({ status, json: { error: { code, message } } });
  await page.route("**/api/v1/**", async route => {
    const path = new URL(route.request().url()).pathname.replace("/api/v1", "");
    if (path === "/auth/me") return ok(route, { user, organization: { id: "org" } });
    if (path === "/spaces/current") return ok(route, { space: { name: "Prueba" } });
    if (path === "/spaces/current/directory") return ok(route, { people: [] });
    if (path === "/rooms") return ok(route, { rooms: [room] });
    if (path === "/rooms/" + room.id + "/snapshot") return ok(route, { snapshot: { room, cursor: "0", ...options.snapshot } });
    if (path === "/rooms/" + room.id + "/events") {
      return route.fulfill({ contentType: "text/event-stream", body: ": prueba\n\n" });
    }
    if (path === "/roomy/me") return ok(route, { orgEnabled: true, profile: { enabled: true }, features: { read: true, wake: true }, settings: { name: "Roomy" } });
    if (path === "/roomy/me/thread") return ok(route, { messages: state.thread });
    if (path === "/roomy/me/usage") {
      if (state.breakRefresh) return fail(route, 503, "http_503", "No se pudo consultar la cuota.");
      return ok(route, { usage: { lastHourReplies: 0, todayCostUsd: 0, limits: { hourlyReplyLimit: 80, dailyCostLimitUsd: 3 } } });
    }
    if (path === "/roomy/me/confirmations") return ok(route, { confirmations: [] });
    if (path === "/roomy/me/wakes") {
      state.wakeReads += 1;
      return ok(route, { wakes: state.wakes });
    }
    if (path === "/roomy/me/messages") {
      const body = route.request().postDataJSON();
      state.posts.push(body);
      const n = state.posts.length;
      const userMessage = { id: "user-" + n, role: "user", body: body.text, contextRoomId: body.roomId, turnId: "turn-" + n };
      const message = { id: "assistant-" + n, role: "assistant", body: "Respuesta de prueba", turnId: userMessage.turnId };
      return options.onPost
        ? options.onPost({ route, state, userMessage, message, ok, fail })
        : ok(route, { userMessage, message });
    }
    return ok(route, {});
  });
  await page.goto(origin + "/workspace.html");
  await page.locator("#home-room-list .home-room").click();
  await page.locator("#roomy-toggle").click();
  const panel = page.locator("#roomy-panel");
  await panel.waitFor();
  const input = page.locator("#roomy-input");
  await page.waitForFunction(() => document.activeElement?.id === "roomy-input");
  return { page, state, input, send: page.locator("#roomy-send"), error: page.locator("#roomy-error"), files: page.locator("#roomy-messages") };
}

function gate() {
  let release;
  const waiting = new Promise(ok => { release = ok; });
  return { waiting, release };
}

test("clears the composer before the reply, suppresses 2nd send and preserves a newer draft if refresh fails", async t => {
  const g = gate();
  const { page, state, input, send, files } = await fixture(t, {
    onPost: async ({ route, state, userMessage, message, ok }) => {
      await g.waiting;
      state.thread.push(userMessage, message);
      state.breakRefresh = true;
      return ok(route, { userMessage, message });
    }
  });
  try {
    await input.fill(" Primer mensaje ");
    await send.click();
    assert.equal(await input.inputValue(), "");
    assert.equal(await page.locator("#roomy-activity").textContent(), "Pensando…");
    await input.fill("Borrador nuevo");
    assert.equal(await send.isDisabled(), true);
    await input.press("Enter");
    assert.equal(await input.inputValue(), "Borrador nuevo");
  } finally { g.release(); }
  await files.getByText("Respuesta de prueba", { exact: true }).waitFor();
  assert.equal(await input.inputValue(), "Borrador nuevo");
  assert.deepEqual(state.posts, [{ text: "Primer mensaje", roomId: "room-test" }]);
  assert.equal(await page.locator("#roomy-recovery").isHidden(), true);
});

test("restores the original spacing and newlines when the server rejects an untouched draft", async t => {
  const { page, state, input, error } = await fixture(t, {
    onPost: ({ route, fail }) => fail(route, 429, "roomy_hourly_limit", "Esperá antes de enviar.")
  });
  const raw = "  una línea\nsegunda línea.  ";
  await input.fill(raw);
  await input.press("Enter");
  await error.filter({ hasText: "Esperá antes de enviar." }).waitFor();
  assert.equal(await input.inputValue(), raw);
  assert.equal(await page.locator("#roomy-recovery").isHidden(), true);
  assert.equal(state.posts.length, 1);
});

test("retains a failed draft separately without replacing a newer one", async t => {
  const g = gate();
  const { page, input, send, error } = await fixture(t, {
    onPost: async ({ route, fail }) => {
      await g.waiting;
      return fail(route, 429, "roomy_hourly_limit", "Esperá antes de enviar.");
    }
  });
  const raw = "  borrador anterior\n  ";
  try {
    await input.fill(raw);
    await send.click();
    await input.fill("El nuevo no se toca.");
  } finally { g.release(); }
  await error.filter({ hasText: "Esperá antes de enviar." }).waitFor();
  assert.equal(await input.inputValue(), "El nuevo no se toca.");
  const recover = page.getByRole("button", { name: "Recuperar borrador" });
  assert.equal(await recover.isDisabled(), true);
  await input.clear();
  await recover.click();
  assert.equal(await input.inputValue(), raw);
});

test("does not restore a message saved before a model failure", async t => {
  const { page, input, send, error, files } = await fixture(t, {
    onPost: ({ route, state, userMessage, fail }) => {
      state.thread.push(userMessage);
      return fail(route, 503, "roomy_model_unavailable", "No pude consultar el modelo.");
    }
  });
  await input.fill("Ya quedó en el hilo");
  await send.click();
  await error.filter({ hasText: /Tu mensaje quedó en el hilo/ }).waitFor();
  await files.getByText("Ya quedó en el hilo", { exact: true }).waitFor();
  assert.equal(await input.inputValue(), "");
  assert.equal(await page.locator("#roomy-recovery").isHidden(), true);
});

test("preserves an ambiguous send for explicit recovery and never resends automatically", async t => {
  const { page, state, input, send } = await fixture(t, {
    onPost: ({ route }) => route.abort()
  });
  await input.fill(" No sabemos si llegó. ");
  await send.click();
  await page.getByText(/Revisá el hilo antes de volver a enviarlo/).waitFor();
  assert.equal(await input.inputValue(), "");
  await page.getByRole("button", { name: "Recuperar borrador" }).click();
  assert.equal(await input.inputValue(), " No sabemos si llegó. ");
  assert.equal(state.posts.length, 1);
});

test("leaves activity and actual cost collapsed on mobile, and refreshes without losing disclosure focus", async t => {
  const done = { status: "succeeded", agentName: "Clara", roomName: "Marketing", reason: "Revisar el cartel", actualCostUsd: 0.02 };
  const { page, state } = await fixture(t, { viewport: { width: 390, height: 844 }, wakes: [done] });
  const details = page.locator("#roomy-wakes");
  const summary = details.locator("summary");
  const badge = page.locator("#roomy-wakes-status");
  assert.equal(await details.evaluate(el => el.open), false);
  assert.equal(await badge.isHidden(), true);
  assert.equal(await details.getByText("Clara · Marketing", { exact: true }).isHidden(), true);
  state.wakes = [
    { ...done, agentName: "Julia", status: "running" },
    { ...done, agentName: "Teo", status: "failed", errorCode: "job_failed" },
    done
  ];
  await summary.focus();
  await summary.press("Enter");
  await details.getByText(/1 en curso · 1 con error/).waitFor();
  await details.getByText("Clara · Marketing", { exact: true }).waitFor();
  await details.getByText("Costo real US$ 0.02", { exact: true }).waitFor();
  assert.equal(await summary.evaluate(el => el === document.activeElement), true);
  assert.equal(state.wakeReads, 2);
  await summary.press("Enter");
  assert.equal(await details.evaluate(el => el.open), false);
  assert.equal(await badge.isVisible(), true);
});

test("does not send Enter while a keyboard composition is active", async t => {
  const { input, state } = await fixture(t);
  await input.fill("Composición");
  await input.dispatchEvent("keydown", { key: "Enter", isComposing: true });
  assert.equal(await input.inputValue(), "Composición");
  assert.equal(state.posts.length, 0);
});


test("el informe se pliega, el Director y A2UI siguen visibles y Roomy conserva el borrador", async t => {
  const members = ["Clara", "Nico", "Seba"].map((name,i) => ({
    principal: {name, id:name, type:i===2?"human":"agent", role:"Equipo", initials:name[0]}, role:i===2?"owner":"agent"
  }));
  const block = "⟦a2ui⟧"+JSON.stringify({title:"Revisar lote",buttons:[
    {label:"Aprobar lote", endpoint:"/rooms/room-test/star/leads/approve", body:{artifactId:"demo"}}
  ]});
  const messages = ["Pedido","Lo coordino","Resumen breve\nInforme detallado"+block,"Siguiente paso: revisar"].map((text,i)=>({
    id:String(i), text, createdAt:new Date().toISOString(), author:members[[2,1,0,1][i]].principal,
    direction:{role:["handoff","director","specialist","director"][i], phase:i===2?"approval":"done"}
  }));
  const {page,input,state,files} = await fixture(t,{snapshot:{members,messages}});
  const report = page.locator("details.specialist-report");
  await report.waitFor();
  assert.equal(await report.evaluate(el=>el.open),false);
  assert.equal(await page.getByText("Vía Roomy",{exact:true}).isVisible(),true);
  assert.equal(await page.getByText("Siguiente paso: revisar").isVisible(),true);
  assert.equal(await page.getByText("Aprobar lote",{exact:true}).isVisible(),true);
  await report.locator("summary").click();
  assert.equal(await report.locator("p").isVisible(),true);
  await report.locator("summary").press("Enter");
  assert.equal(await report.locator("p").isVisible(),false);
  await input.fill("Mi borrador");
  state.thread.push({id:"result",role:"event",body:"Producto · Revisar el borrador"});
  await page.locator("#roomy-close").click();
  await page.locator("#roomy-toggle").click();
  await files.getByText("Producto · Revisar el borrador").waitFor();
  assert.equal(await input.inputValue(),"Mi borrador");
});

test("el Director muestra la síntesis y pliega cada consulta como texto sin acciones", async t => {
  const author = {type:"agent", id:"director", name:"Nico", role:"Estrategia", initials:"N"};
  const messages = [{
    author, id:"final", text:"Siguiente paso: evaluar el taller", createdAt:new Date().toISOString(),
    direction:{role:"director", phase:"done", consultations:[
      {title:"Público", phase:"done", text:"Detalle del segmento <button>Enviar</button>"},
      {title:"Riesgos", phase:"error", text:"Sin datos suficientes"}
    ]}
  }];
  const {page} = await fixture(t,{snapshot:{members:[{principal:author,role:"agent"}],messages}});
  const reports = page.locator("details.specialist-report");
  await reports.first().waitFor();
  assert.equal(await reports.count(),2);
  assert.equal(await page.locator("details.specialist-report[open]").count(),0);
  assert.equal(await page.getByText("Siguiente paso: evaluar el taller").isVisible(),true);
  await reports.first().locator("summary").click();
  assert.equal(await reports.first().locator("p").isVisible(),true);
  assert.equal(await reports.first().locator("button").count(),0);
  assert.equal(await reports.last().locator("p").isVisible(),false);
  await reports.first().locator("summary").press("Enter");
  assert.equal(await reports.first().locator("p").isVisible(),false);
});
