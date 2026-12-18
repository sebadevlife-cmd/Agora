(() => {
  "use strict";
  const esc = (value) =>
    String(value ?? "").replace(
      /[&<>"']/g,
      (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
    );
  const stages = {
    draft: "Borrador",
    queued: "Programado",
    sending: "En curso",
    sent: "Aceptado",
    unknown: "Por confirmar",
    failed: "Fallido",
    reply: "Respuesta",
    interested: "Con interés",
    booked: "Reunión",
    lost: "Sin interés",
    blocked: "Baja",
  };
  const labels = {
    ...stages,
    research: "Búsqueda automática",
    plan: "Plan de búsqueda",
    discovered: "Empresas consultadas",
    research_failed: "Búsqueda interrumpida · revisá Hunter",
    created: "Campaña creada",
    import: "Importación",
    start: "Activación",
    pause: "Pausa",
    settings: "Límites",
    archive: "Archivo",
    restore: "Restauración",
    verify: "Verificación",
    approved: "Aprobación",
    evidence: "Evidencia web",
    qualify: "Calificación",
    crm: "Propuesta en GHL",
    calendar: "Invitación de Calendar",
    reply_draft: "Borrador en Gmail",
    hunter: "Consulta de Hunter",
    skills: "Permisos de especialistas",
    auto_pause: "Pausa automática",
    complaint: "Queja",
    hard_bounce: "Rebote permanente",
    edit: "Edición",
    attempt: "Intento de envío",
    cancel: "Cancelación",
    revoked: "Permiso retirado",
  };
  const tabs = { leads: "Contactos", inbox: "Respuestas", report: "Resultados", settings: "Configuración" };
  const date = (d) => (d ? new Date(d).toLocaleString("es-ES", { dateStyle: "short", timeStyle: "short" }) : "");
  const icon = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="13" r="9"/><circle cx="11" cy="13" r="5"/><path d="M11 13 21 3m-4 0v4h4"/></svg>`;
  const btn = (act, text, css = "", args = "") =>
    `<button type="button" class="gt-btn ${css}" data-gt="${act}" ${args}>${text}</button>`;
  const field = (key, label, value = "", attr = "", type = "text") =>
    `<label>${label}<input type="${type}" name="${key}" value="${esc(value)}" ${attr}></label>`;
  const status = (c) => (c.archived ? "Archivada" : c.active ? "Activa" : "En pausa");
  const chip = (s) => `<span class="gt-tag gt-${s}">${esc(stages[s])}</span>`;
  const verifyText = { valid: "Verificado", invalid: "Inválido", unknown: "Sin verificar" };
  const root = document.createElement("dialog");
  root.className = "gt";
  root.setAttribute("aria-label", "Prospección de Marketing");
  document.body.append(root);
  const openButton = document.createElement("button");
  openButton.id = "gt-open";
  openButton.innerHTML = icon + "<span>Prospección</span>";
  openButton.title = "Prospección de Marketing";
  openButton.setAttribute("aria-label", "Prospección de Marketing");
  const $ = (s) => root.querySelector(s);
  let ctx,
    roomId,
    base,
    catalog,
    view,
    key,
    tab,
    selected,
    query,
    filter,
    offset,
    busy = false,
    epoch = 0;
  let proposal = {},
    targets = [],
    excerpt = "",
    source = {},
    step = 0;
  const api = () => ctx.api.api;
  const current = () => view.contacts.find((p) => p.id === selected);
  const endpoint = () => base + "/" + key;
  const person = () => endpoint() + "/contacts/" + selected;
  const note = (message, error = false) => {
    const el = $(".gt-note");
    if (el) {
      el.textContent = message;
      el.hidden = !message;
      el.classList.toggle("error", error);
    }
  };
  function reset() {
    tab = "leads";
    selected = null;
    filter = "";
    query = "";
    offset = 0;
    step = 0;
    proposal = {};
    targets = [];
    excerpt = "";
    source = {};
  }
  window.RoomsProspecting = {
    mount(context, room) {
      ctx = context;
      if (room?.id !== roomId) {
        if (root.open) root.close();
        roomId = room?.id;
        base = "/rooms/" + roomId + "/prospecting";
      }
      const show =
        ctx.live &&
        room?.slug === "marketing" &&
        room.kind === "department" &&
        ["owner", "editor"].includes(room.myRole);
      if (show && !openButton.isConnected) document.getElementById("room-menu").before(openButton);
      if (!show) openButton.remove();
    },
  };
  root.addEventListener("close", () => {
    epoch++;
    busy = false;
    root.replaceChildren();
    view = catalog = null;
    reset();
  });
  async function run(task) {
    if (busy) return;
    const token = epoch;
    busy = true;
    root.setAttribute("aria-busy", "true");
    note("");
    try {
      await task(token);
    } catch (e) {
      if (token === epoch) note(e.message || "No pudimos completar el pedido.", true);
    } finally {
      if (token === epoch) {
        busy = false;
        root.removeAttribute("aria-busy");
      }
    }
  }
  async function reload(token, prefer = key) {
    const data = await api().get(base);
    if (token !== epoch) return;
    const next = data.campaigns.find((c) => c.id === prefer) || data.campaigns[0];
    const details = next ? await api().get(base + "/" + next.id) : null;
    if (token !== epoch) return;
    catalog = data;
    view = details;
    key = next?.id;
    if (!view) tab = "new";
    if (view && !current()) {
      selected = view.contacts[0]?.id;
      step = current()?.step || 0;
    }
    draw();
  }
  openButton.onclick = () => {
    reset();
    key = undefined;
    root.innerHTML = `<header class="gt-top"><strong>${icon} Prospección</strong>${btn("close", "×", "gt-close", 'aria-label="Cerrar"')}</header><div class="gt-note" role="status">Abriendo campañas…</div>`;
    root.showModal();
    run((token) => reload(token));
  };
  function draw() {
    const c = view?.campaign;
    root.innerHTML = `<header class="gt-top"><strong>${icon} Prospección</strong><span>Marketing</span><div class="gt-spacer"></div>
      ${catalog.campaigns.length ? `<select aria-label="Campaña" id="gt-switch">${catalog.campaigns.map((i) => `<option value="${i.id}" ${i.id === key ? "selected" : ""}>${esc(i.brief.name)} · ${i.total}${i.archived ? " · Archivada" : ""}</option>`).join("")}</select>` : ""}
      ${tab !== "new" ? btn("new", "+ Nueva", "primary") : key ? btn("back", "Volver") : ""}
      ${btn("refresh", "↻", "gt-close", 'aria-label="Actualizar" title="Actualizar"')}${btn("close", "×", "gt-close", 'aria-label="Cerrar"')}</header>
      <div class="gt-note" role="status" hidden></div>
      <main class="gt-content">${
        tab === "new"
          ? builder()
          : `<div class="gt-row gt-head"><div><h2>${esc(c.brief.name)}</h2><p>${esc([c.brief.segment, c.brief.persona, c.brief.market].filter(Boolean).join(" · "))}</p></div>
        <span class="gt-state ${c.active ? "on" : ""}">${status(c)}</span><div class="gt-spacer"></div>
        ${catalog.owner && !c.archived ? btn(c.active ? "pause" : "start", c.active ? "Pausar" : "Activar cola", "", !catalog.worker && !c.active ? 'disabled title="El servidor tiene desactivada la cola"' : "") : ""}
        ${!c.archived ? btn("add", "+ Contactos", "primary") : ""}</div>
        <nav>${Object.entries(tabs)
          .map(([k, label]) =>
            btn(
              "tab",
              label + (k === "leads" ? " · " + view.contacts.length : ""),
              k === tab ? "chosen" : "",
              `data-k="${k}"`,
            ),
          )
          .join("")}</nav>
        ${tab === "add" ? sources() : tab === "settings" ? settings() : tab === "report" ? report() : workspace()}`
      }</main>`;
    if (tab === "leads" || tab === "inbox") paintList();
  }
  function builder() {
    const b = proposal;
    return `<div class="gt-builder"><section><div class="gt-kicker">01 &nbsp; / &nbsp; OFERTA</div><h2>¿Qué querés vender?</h2>
      <p>Empezá por la web de tu negocio o describí la oferta. Después elegí a quién contactar.</p>
      <form data-form="study">
      ${field("site", "Sitio web", source.site, 'placeholder="tuempresa.com" maxlength="300"')}
      <label>Descripción<textarea name="description" rows="4" placeholder="Ayudamos a academias a responder consultas de admisión…" maxlength="3000">${esc(source.description)}</textarea></label>
      <label class="gt-check"><input name="ai" type="checkbox" ${source.ai !== false ? "checked" : ""}> Proponer perfiles con la IA de Rooms</label>
      <button class="gt-btn primary">Analizar oferta →</button></form>
      ${excerpt ? `<details><summary>Texto de la portada</summary><p>${esc(excerpt)}</p></details>` : ""}
      ${targets.length ? `<h3>Perfiles sugeridos</h3>${targets.map((t, i) => btn("target", `<b>${esc(t.segment)}</b><small>${esc(t.persona)} · ${esc(t.pain)}</small>`, "gt-target", `data-i="${i}"`)).join("")}` : `<div class="gt-art"><svg viewBox="0 0 320 110" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="1.4">${[12, 32, 55, 78, 99].map((y) => `<path d="M10 ${y} C130 ${y} 120 55 232 55" />`).join("")}<circle cx="248" cy="55" r="44"/><circle cx="248" cy="55" r="32"/><circle cx="248" cy="55" r="20"/></g><circle cx="248" cy="55" r="9" fill="currentColor"/></svg><b>¿Querés explorar el flujo?</b><p>Usá un ejemplo ficticio editable.</p>${btn("sample", "Cargar ejemplo")}</div>`}
      </section><section><div class="gt-kicker">02 &nbsp; / &nbsp; CAMPAÑA</div><h2>Definí tu público</h2><p>Podés completar todo a mano. La campaña empieza en pausa.</p>
      <form data-form="create">
      ${field("name", "Nombre de campaña", b.name, 'required maxlength="100" placeholder="Admisiones · España"')}
      ${field("offer", "Propuesta de valor", b.offer, 'required maxlength="500"')}
      <div class="gt-two">${field("segment", "Tipo de empresa", b.segment, 'required maxlength="180"')}${field("persona", "Cargo o decisor", b.persona, 'required maxlength="160"')}</div>
      <div class="gt-two">${field("market", "Mercado", b.market, 'maxlength="90"')}${field("pain", "Problema a resolver", b.pain, 'maxlength="220"')}</div>
      ${field("cta", "Pregunta de cierre", b.cta || "¿Te viene bien una demo breve?", 'required maxlength="160"')}
      ${field("booking", "Enlace de agenda (opcional)", b.booking, 'placeholder="https://…" maxlength="500"', "url")}
      <div class="gt-two"><label>Seguimientos<select name="follow">${["Ninguno", "Día 3", "Días 3 y 8"].map((x, i) => `<option value="${i}" ${Number(b.follow ?? 1) === i ? "selected" : ""}>${x}</option>`).join("")}</select></label>
      ${field("daily", "Máximo diario", b.daily || 10, 'min="1" max="100" required', "number")}</div>
      <button class="gt-btn primary">Crear campaña →</button></form></section></div>`;
  }
  const sampleCSV =
    "email,nombre,empresa,cargo,sector,pais,señal\nines@example.org,Inés,Campus Norte,Directora,Academias,España,apertura de una nueva sede\nleo@example.org,Leo,Base Sur,Coordinador,Formación,Chile,curso de verano\nvera@example.org,Vera,Aula Dos,Directora,Academias,España,";
  function sources() {
    return `<div class="gt-builder"><section><h2>Buscá empresas</h2><p>Consultá Hunter por segmento y mercado. Cada consulta busca en cinco dominios y puede consumir créditos.</p>
      <div class="gt-art"><b>${esc(view.campaign.brief.segment)}</b><p>${esc(view.campaign.brief.market || "Todos los mercados")}</p>
      ${catalog.hunter ? btn("discover", offset ? "Buscar 5 más" : "Buscar en Hunter", "primary") : `<p>Falta la clave <code>gtm.hunter</code> en Conectores.</p>`}</div>
      <p id="gt-domains"></p><p>Revisá los resultados. El puntaje mide coincidencias con tu perfil y cada correo se verifica por separado.</p></section>
      <section><h2>Importá tu lista</h2><p>Subí un CSV o pegá celdas con encabezados. Se requieren email y empresa. Máximo 500 filas por lote.</p>
      <form data-form="import"><label>Archivo CSV o TSV<input type="file" id="gt-file" accept=".csv,.tsv,text/csv"></label>
      <label>Datos<textarea name="sheet" rows="7" required maxlength="350000" placeholder="email,nombre,empresa,cargo,sector,pais,señal"></textarea></label>
      <div class="gt-row">${btn("example", "Ejemplo ficticio")}<button class="gt-btn primary">Importar y puntuar</button></div></form></section></div>`;
  }
  function workspace() {
    return `<div class="gt-board"><aside><div class="gt-filters"><input aria-label="Buscar" type="search" placeholder="Buscar contacto…" value="${esc(query)}" id="gt-find">
      <select aria-label="Estado" id="gt-filter"><option value="">Todos</option>${Object.entries(stages)
        .map(([v, s]) => `<option value="${v}" ${filter === v ? "selected" : ""}>${s}</option>`)
        .join("")}</select></div>
      <div id="gt-list"></div></aside><article id="gt-detail"></article></div>`;
  }
  function paintList() {
    const rows = view.contacts.filter(
      (p) =>
        (tab !== "inbox" || ["reply", "interested", "booked", "lost", "blocked"].includes(p.stage)) &&
        (!filter || filter === p.stage) &&
        [p.email, p.profile.company, p.profile.name, p.profile.role]
          .join(" ")
          .toLowerCase()
          .includes(query.toLowerCase()),
    );
    if (!rows.some((p) => p.id === selected)) {
      selected = rows[0]?.id;
      step = rows[0]?.step || 0;
    }
    $("#gt-list").innerHTML =
      rows
        .map(
          (
            p,
          ) => `<button data-gt="pick" data-id="${p.id}" class="gt-person ${selected === p.id ? "current" : ""}"><span class="gt-initial">${esc((p.profile.name || p.profile.company).slice(0, 1).toUpperCase())}</span>
      <span><b>${esc(p.profile.name || p.email)}</b><small>${esc(p.profile.company)}</small>${chip(p.stage)}</span>
      <strong title="Afinidad sobre 100">${p.profile.score}</strong></button>`,
        )
        .join("") || "<p>Sin contactos en esta vista.</p>";
    const p = current();
    $("#gt-detail").innerHTML = p
      ? detail(p)
      : `<div class="gt-empty">${icon}<h2>${tab === "inbox" ? "Todavía no hay respuestas" : view.contacts.length ? "Sin coincidencias" : "Encontrá a tus primeros clientes"}</h2>
      <p>${tab === "inbox" ? "Las respuestas detienen el seguimiento automático." : view.contacts.length ? "Probá con otro filtro." : "Importá tu lista o buscá empresas por segmento. Se generan borradores sin enviar correos."}</p>${!view.contacts.length && !view.campaign.archived ? btn("add", "Agregar contactos", "primary") : ""}</div>`;
  }
  function detail(p) {
    const f = p.profile,
      can = !view.campaign.archived,
      editable = can && ["draft", "failed"].includes(p.stage);
    const msg = p.sequence[step],
      canEdit = editable && step >= p.step;
    const history = view.events.filter((e) => e.contact_id === p.id && e.detail.text);
    const assessment = view.events.find((e) => e.contact_id === p.id && e.kind === "qualify")?.detail;
    const priority = { high: "Prioridad alta", review: "Revisar encaje", discard: "Descartado por el equipo" };
    return `<section class="gt-person-head"><div class="gt-row"><h2>${esc(f.name || f.company)}</h2>${chip(p.stage)}<div class="gt-spacer"></div>
      ${view.campaign.autonomy && catalog.worker && editable && (catalog.hunter || f.verification === "valid") ? btn("prepare", "Preparar con el equipo") : ""}
      ${view.campaign.autonomy && catalog.worker && can && p.stage !== "blocked" && (p.step > 0 || ["sent", "reply", "interested", "booked"].includes(p.stage)) ? btn("sync", "Revisar en Gmail") : ""}
      ${can && p.stage !== "blocked" ? btn("ghl", "Proponer en GHL") : ""}</div>
      <p>${esc([f.role, f.company, f.market, f.source].filter(Boolean).join(" · "))}</p>
      <div class="gt-row"><b>${esc(p.email)}</b><small>${verifyText[f.verification]}</small>${editable && catalog.hunter ? btn("verify", "Verificar con Hunter") : ""}</div>
      <div class="gt-score"><b>${f.score}/100</b> <span>${esc(f.reasons.join(" · ") || "Sin coincidencias")}</span></div>
      ${assessment ? `<p><b>${esc(priority[assessment.priority])}</b> · ${esc(assessment.reason)}</p>` : ""}
      ${f.signal ? `<p>Señal · ${esc(f.signal)}</p>` : ""}</section>
      ${
        history.length
          ? `<section class="gt-replies"><h3>Respuestas</h3>${history.map((e) => `<p>${esc(e.detail.text)}<small>${date(e.created_at)}</small></p>`).join("")}
      ${!["lost", "blocked"].includes(p.stage) ? btn("answer", "Sugerir respuesta con IA") + `<textarea id="gt-answer" hidden rows="4" aria-label="Respuesta sugerida"></textarea>` : ""}</section>`
          : ""
      }
      <div class="gt-row gt-steps">${p.sequence.map((_, i) => btn("step", i === 0 ? "Inicio · " + f.variant : "Día " + (i === 1 ? 3 : 8), i === step ? "chosen" : "", `data-i="${i}"`)).join("")}
      <div class="gt-spacer"></div>${canEdit ? btn("write", "✦ Personalizar con IA") : ""}</div>
      <form data-form="edit">${field("subject", "Asunto", msg.subject, canEdit ? 'required maxlength="180"' : "readonly")}
      <label>Mensaje<textarea name="body" rows="7" maxlength="3500" ${canEdit ? "required" : "readonly"}>${esc(msg.body)}</textarea></label>
      <small>${esc(catalog.footer)}</small><div class="gt-row">${canEdit ? '<button class="gt-btn primary">Guardar borrador</button>' : ""}
      ${p.stage !== "blocked" ? btn("copy", "Copiar correo") : ""}</div></form>
      ${
        editable
          ? approval(p)
          : p.stage === "queued"
            ? `<div class="gt-strip">Programado desde ${date(p.due_at)} ${btn("cancel", "Retirar de la cola")}</div>`
            : p.stage === "unknown"
              ? "<p>Revisá la entrega en Brevo. No se reintentará automáticamente.</p>"
              : ""
      }
      <details class="gt-history"><summary>Historial de este contacto</summary>${btn("history", "Consultar actividad")}<div id="gt-events"></div></details>
      ${
        can && p.stage !== "blocked"
          ? `<details ${tab === "inbox" ? "open" : ""}><summary>Registrar respuesta, reunión o baja</summary>
      <form data-form="outcome"><label>Resultado<select name="kind"><option value="message">Clasificar respuesta</option><option value="interested">Con interés</option><option value="booked">Reunión confirmada</option><option value="lost">Sin interés</option><option value="blocked">Baja en toda la organización</option></select></label>
      <textarea name="text" aria-label="Respuesta" rows="3" maxlength="3500" placeholder="Pegá la respuesta recibida…"></textarea>
      <small>Se detiene el seguimiento de este contacto.</small><button class="gt-btn">Registrar</button></form></details>`
          : ""
      }`;
  }
  function approval(p) {
    const reason = !catalog.owner
      ? "La persona propietaria de la sala puede aprobar envíos."
      : !catalog.from
        ? "Configurá gtm.brevo en Conectores para programar envíos."
        : !catalog.worker
          ? "El procesamiento automático está desactivado."
          : p.profile.verification !== "valid"
            ? "Verificá el correo con Hunter para habilitar el envío."
            : "";
    if (reason) return `<p class="gt-strip">${reason}</p>`;
    return `<details><summary>Programar desde ${esc(catalog.from)}</summary><form data-form="approve">
      <p>Se enviará el paso ${p.step + 1} a ${esc(p.email)} dentro de la franja de la campaña cuando la cola esté activa.</p>
      ${field("at", "Desde (hora local)", "", "", "datetime-local")}
      ${catalog.inbound && p.sequence.length > p.step + 1 ? `<label class="gt-check"><input type="checkbox" name="auto"> Revisé y apruebo también los seguimientos guardados. La recepción de respuestas está conectada.</label>` : ""}
      <label class="gt-check"><input type="checkbox" name="permission" required> Confirmo que este contacto dio permiso para recibir estos correos.</label>
      <button class="gt-btn primary">Aprobar y programar</button></form></details>`;
  }
  function report() {
    const sum = (k) => view.metrics.reduce((n, r) => n + r[k], 0);
    const meetings = view.contacts.filter((p) => p.stage === "booked").length;
    const hot = view.contacts.filter((p) => ["booked", "interested"].includes(p.stage)).length;
    const stats = [
      ["Contactos", view.contacts.length],
      ["Correos aceptados", sum("sent")],
      ["Respuestas", sum("replies")],
      ["Con interés", hot],
      ["Reuniones", meetings],
      ["Coste por interesado", hot ? (sum("cost") / hot).toFixed(2) + " €" : "—"],
    ];
    return `<div class="gt-stats">${stats.map(([label, n]) => `<section><small>${label}</small><strong>${n}</strong></section>`).join("")}</div>
      <div class="gt-builder"><section><div class="gt-row"><h3>Variantes de apertura</h3>${btn("export", "Exportar CSV")}</div>
      ${["A", "B"]
        .map((v) => {
          const m = view.metrics.find((r) => r.variant === v);
          const count = view.contacts.filter((p) => p.profile.variant === v).length;
          const wins = view.contacts.filter(
            (p) => p.profile.variant === v && ["interested", "booked"].includes(p.stage),
          ).length;
          return `<div class="gt-strip"><b>${v === "A" ? "A · Contexto" : "B · Problema"}</b><p>${count} contactos · ${m?.reached || 0} alcanzados · ${wins} con interés</p><progress value="${wins}" max="${count || 1}"></progress></div>`;
        })
        .join("")}
      <p>${view.winner ? "Se prioriza " + view.winner + " en 3 de cada 4 borradores nuevos." : "Reparto alternado. Se prioriza una variante al alcanzar 20 contactos por grupo con correos aceptados y 10 puntos de diferencia en interés."}</p>
      <p>Coste estimado de envíos aceptados · ${sum("cost").toFixed(2)} €. Las respuestas y reuniones incluyen registros manuales.</p>
      </section><section><h3>Actividad reciente</h3>${view.events.map((e) => `<div class="gt-event"><b>${esc(labels[e.kind] || e.kind)}</b><small>${esc(view.contacts.find((p) => p.id === e.contact_id)?.profile.company || "")} · ${e.actor_id ? "Persona" : "Sistema"} · ${date(e.created_at)}</small></div>`).join("")}</section></div>`;
  }
  function researchPlan(c) {
    if (!catalog.owner || c.archived) return "";
    return `<details open><summary>Prospección automática · ${c.runs_left} lotes pendientes</summary>
      <p>Con la cola activa, una búsqueda cada 24 horas. Por lote se consultan hasta cinco empresas y se verifica el mejor contacto nuevo. Consume créditos de Hunter. Cada resultado queda en borrador.</p>
      ${
        (catalog.hunter && catalog.worker) || c.runs_left
          ? `<form data-form="plan">
        ${field("runs", "Lotes restantes (0 para detener)", c.runs_left, 'min="0" max="7" required', "number")}
        <label class="gt-check"><input name="ai" type="checkbox" ${c.research_ai ? "checked" : ""}> Personalizar el primer correo del mejor contacto verificado con IA</label>
        <button class="gt-btn">Guardar plan</button></form>`
          : "<small>Requiere Hunter y el procesamiento de trabajos activo.</small>"
      }</details>`;
  }
  function specialists(c) {
    const levels = [
      "0 · Solo consulta",
      "1 · Aprobar cada cambio",
      "2 · Preparar borradores y fichas",
      "3 · Buscar y verificar con límite",
    ];
    if (!catalog.owner || c.archived) return `<h3>Especialistas</h3><p>${levels[c.autonomy]}</p>`;
    return `<h3>Especialistas de Marketing</h3>
      <form data-form="skills">
      <label>Autonomía de esta campaña<select name="autonomy">${levels.map((text, i) => `<option value="${i}" ${i === c.autonomy ? "selected" : ""}>${text}</option>`).join("")}</select></label>
      <p>En el nivel 2 se aprueban las consultas de Hunter. En el 3 se descuentan del límite diario del agente. Una búsqueda reserva seis consultas y una verificación reserva una.</p>
      ${field("hunterLimit", "Consultas de Hunter por día UTC · nivel 3", c.hunter_limit || 6, 'min="1" max="100" required', "number")}
      <p>El límite cubre las herramientas de los agentes. El plan de búsqueda programada se configura por separado. La pausa de la cola no impide investigar una ficha a pedido.</p>
      <p>Gmail y Calendar siempre requieren aprobación del titular. El alta en GHL se confirma en su tarjeta. El envío inicial requiere tu autorización.</p>
      <label class="gt-check"><input name="ramp" type="checkbox" ${c.ramp_at ? "checked" : ""}> Empezar con 5 intentos y sumar 5 cada 24 horas hasta el máximo diario</label>
      <button class="gt-btn primary">Guardar permisos</button>
      </form>`;
  }
  function settings() {
    const c = view.campaign,
      b = c.brief;
    return `<div class="gt-builder"><section><h3>Oferta y público</h3>
      <p>${esc(b.offer)}</p><p>${esc([b.segment, b.persona, b.market, b.pain].filter(Boolean).join(" · "))}</p>
      <p>${esc(b.cta)} ${esc(b.booking)}</p>${btn("duplicate", "Crear variante")}
      <h3>Conexiones</h3><div class="gt-strip">Hunter · ${catalog.hunter ? "Clave guardada" : "Sin clave"}<p>Brevo · ${esc(catalog.from || "Sin configurar")}</p>Respuestas · ${catalog.inbound ? "Token guardado" : "Manuales"}</div>
      <p>Configurá los secretos en Conectores. Para automatizar respuestas entrantes, conectá el correo y la agenda desde tu integración a esta ruta.</p>
      <code>POST /api/v1${endpoint()}/inbound</code>${specialists(c)}</section><section><h3>Horario y presupuesto</h3>
      <p>El máximo diario cuenta intentos. El coste estimado excluye las consultas de datos y de IA.</p>
      <form data-form="settings"><div class="gt-two">${field("daily", "Máximo diario", b.daily, 'required min="1" max="100"', "number")}${field("price", "€/correo", b.price, 'required step="0.001" min="0" max="100"', "number")}</div>
      <div class="gt-two">${field("start", "Desde (UTC)", b.start, 'required min="0" max="23"', "number")}${field("end", "Hasta (UTC)", b.end, 'required min="1" max="24"', "number")}</div>
      ${catalog.owner && !c.archived ? '<button class="gt-btn primary">Guardar límites</button>' : ""}</form>
      ${researchPlan(c)}
      <p>Archivar retira los pendientes de la cola y conserva el historial.</p>
      ${catalog.owner ? btn(c.archived ? "restore" : "archive", c.archived ? "Restaurar en pausa" : "Archivar campaña") : ""}</section></div>`;
  }
  function filled(form) {
    return Object.fromEntries(new FormData(form));
  }
  function dirty() {
    if (!view || !current()) return false;
    const form = $('form[data-form="edit"]');
    if (!form) return false;
    const saved = current().sequence[step];
    return form.elements.subject.value !== saved.subject || form.elements.body.value !== saved.body;
  }
  function exportFile() {
    const safe = (v) => {
      const s = String(v ?? "");
      return '"' + (/^[\s]*[=+\-@]/.test(s) ? "'" : "") + s.replaceAll('"', '""') + '"';
    };
    const matrix = [
      [
        "email",
        "nombre",
        "empresa",
        "cargo",
        "sector",
        "pais",
        "señal",
        "estado",
        "puntaje",
        "origen",
        "variante",
        "verificación",
      ],
      ...view.contacts.map(({ profile: f, stage, email }) => [
        email,
        f.name,
        f.company,
        f.role,
        f.sector,
        f.market,
        f.signal,
        stages[stage],
        f.score,
        f.source,
        f.variant,
        verifyText[f.verification],
      ]),
    ];
    const a = document.createElement("a");
    a.href = URL.createObjectURL(
      new Blob(["\uFEFF" + matrix.map((row) => row.map(safe).join(",")).join("\r\n")], {
        type: "text/csv;charset=utf-8",
      }),
    );
    a.download = "contactos-" + key + ".csv";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  async function add(token, input) {
    const res = await api().post(endpoint() + "/import", input);
    if (token !== epoch) return;
    const found = res.domains.length ? " Dominios: " + res.domains.join(", ") + ". " : "";
    if ("offset" in input) offset += 5;
    if (res.added) {
      tab = "leads";
      query = filter = "";
      selected = null;
      await reload(token);
    } else if ("offset" in input) draw();
    note(
      `${res.added} nuevos · ${res.duplicates} repetidos · ${res.invalid} inválidos · ${res.blocked} bajas.${found}${res.failed ? " Fallaron " + res.failed + " dominios." : ""}`,
    );
  }
  async function settingsChange(token, state, settings) {
    await api().post(endpoint() + "/settings", { state, settings, version: view.campaign.version });
    await reload(token);
    note("Campaña actualizada.");
  }
  async function change(token, action, detail = {}) {
    const res = await api().post(person(), { version: current().version, action, ...detail });
    await reload(token);
    note(
      res.stage
        ? "Resultado registrado · " + stages[res.stage]
        : action === "approve"
          ? "Aprobado. Revisá que la cola esté activa."
          : "Cambios guardados.",
    );
  }
  root.oncancel = (e) => {
    if (dirty() && !confirm("¿Salir sin guardar el borrador?")) e.preventDefault();
  };
  root.oninput = (e) => {
    if (busy) return;
    if (e.target.id === "gt-find" && dirty()) {
      e.target.value = query;
      note("Guardá el borrador antes de buscar.", true);
      return;
    }
    if (e.target.id === "gt-find") {
      query = e.target.value;
      paintList();
    }
  };
  root.onchange = (e) => {
    const el = e.target;
    if (el.id === "gt-filter" && dirty()) {
      el.value = filter;
      note("Guardá el borrador antes de filtrar.", true);
      return;
    }
    if (el.id === "gt-filter") {
      filter = el.value;
      paintList();
    }
    if (busy) return;
    if (el.id === "gt-switch" && dirty()) {
      el.value = key;
      note("Guardá el borrador antes de cambiar de campaña.", true);
      return;
    }
    if (el.id === "gt-switch")
      run((token) => {
        reset();
        return reload(token, el.value);
      });
    if (el.id === "gt-file" && el.files[0])
      run(async (token) => {
        if (el.files[0].size > 350000) throw Error("El archivo supera los 350 KB.");
        const text = await el.files[0].text();
        if (token === epoch) $('[name="sheet"]').value = text;
      });
  };
  root.onsubmit = (e) => {
    e.preventDefault();
    const form = e.target,
      input = filled(form);
    run(async (token) => {
      switch (form.dataset.form) {
        case "study": {
          source = { ...input, ai: !!input.ai };
          note("Analizando la oferta…");
          const result = await api().post(base + "/research", source);
          if (token !== epoch) return;
          targets = result.suggestion?.targets || [];
          excerpt = result.excerpt;
          proposal = {
            ...filled($('[data-form="create"]')),
            ...result.suggestion,
            ...targets[0],
            site: result.domain,
            offer: result.suggestion?.offer || (input.description || excerpt).replace(/\s+/g, " ").slice(0, 500),
          };
          draw();
          note(
            targets.length
              ? "Elegí un perfil y revisá la propuesta."
              : result.warning || "Revisá la oferta y completá los campos del perfil.",
          );
          break;
        }
        case "create": {
          const res = await api().post(base, {
            ...input,
            site: source.site || proposal.site || "",
            daily: +input.daily,
            follow: +input.follow,
          });
          if (token !== epoch) return;
          reset();
          tab = "add";
          await reload(token, res.id);
          break;
        }
        case "plan":
          await api().post(endpoint() + "/research-plan", {
            version: view.campaign.version,
            runs: +input.runs,
            ai: !!input.ai,
          });
          await reload(token);
          note("Plan guardado. La búsqueda requiere una cola activa.");
          return;
        case "skills":
          await api().post(endpoint() + "/skills", {
            version: view.campaign.version,
            autonomy: +input.autonomy,
            hunterLimit: +input.hunterLimit,
            ramp: !!input.ramp,
          });
          await reload(token);
          note("Permisos de especialistas actualizados.");
          return;
        case "settings":
          return settingsChange(token, "settings", Object.fromEntries(Object.entries(input).map(([k, v]) => [k, +v])));
        case "import":
          return add(token, input);
        case "edit":
          return change(token, "edit", { sequence: current().sequence.map((m, i) => (i === step ? input : m)) });
        case "approve":
          if (dirty() || step !== current().step)
            throw Error("Guardá el borrador y volvé al paso actual para aprobar.");
          return change(token, "approve", {
            at: input.at ? new Date(input.at).toISOString() : new Date().toISOString(),
            permission: !!input.permission,
            auto: !!input.auto,
          });
        case "outcome":
          if (dirty()) throw Error("Guardá el borrador antes de registrar un resultado.");
          if (input.kind === "blocked" && !confirm("¿Dar de baja este correo en toda la organización?")) return;
          return change(token, "outcome", input);
      }
    });
  };
  root.onclick = (e) => {
    const el = e.target.closest("[data-gt]");
    if (!el) return;
    const action = el.dataset.gt;
    if (action === "close") {
      if (dirty() && !confirm("¿Salir sin guardar el borrador?")) return;
      root.close();
      return;
    }
    run(async (token) => {
      const p = view && current();
      if (dirty() && !["copy", "write"].includes(action)) throw Error("Guardá el borrador antes de continuar.");
      switch (action) {
        case "new":
          reset();
          tab = "new";
          break;
        case "back":
          reset();
          break;
        case "refresh":
          return reload(token);
        case "tab":
          tab = el.dataset.k;
          filter = query = "";
          break;
        case "add":
          tab = "add";
          break;
        case "sample":
          proposal = {
            name: "Admisiones · España",
            offer: "Ayudamos a las academias a responder consultas de admisión con su equipo actual.",
            segment: "Academias",
            persona: "Directora",
            market: "España",
            pain: "el seguimiento de consultas",
            cta: "¿Vemos un ejemplo de cinco minutos?",
          };
          source = {};
          break;
        case "target":
          proposal = { ...filled($('[data-form="create"]')), ...targets[+el.dataset.i] };
          break;
        case "duplicate":
          reset();
          proposal = { ...view.campaign.brief, name: (view.campaign.brief.name + " · Variante").slice(0, 100) };
          source = { site: proposal.site };
          tab = "new";
          break;
        case "example":
          $('[name="sheet"]').value = sampleCSV;
          return;
        case "discover":
          note("Consultando Hunter…");
          return add(token, { offset });
        case "pick":
          selected = el.dataset.id;
          step = current().step;
          paintList();
          return;
        case "step":
          step = +el.dataset.i;
          paintList();
          return;
        case "write":
        case "answer": {
          note("Preparando borrador con el modelo de la sala…");
          const reply =
            action === "answer"
              ? view.events.find((ev) => ev.contact_id === selected && ev.detail.text)?.detail.text
              : undefined;
          const result = await api().post(person() + "/write", { step, reply });
          if (token !== epoch) return;
          if (reply) {
            $("#gt-answer").hidden = false;
            $("#gt-answer").value = result.body;
          } else {
            $('[name="subject"]').value = result.subject;
            $('[name="body"]').value = result.body;
          }
          note("Revisá el texto generado antes de usarlo.");
          return;
        }
        case "copy":
          await navigator.clipboard.writeText(
            $('[name="subject"]').value + "\n\n" + $('[name="body"]').value + "\n\n" + catalog.footer,
          );
          note("Correo copiado.");
          return;
        case "history": {
          const data = await api().get(person() + "/history");
          if (token === epoch)
            $("#gt-events").innerHTML =
              data.events
                .map(
                  (ev) =>
                    `<div class="gt-event"><b>${esc(labels[ev.kind] || ev.kind)}</b><small>${date(ev.created_at)} · ${esc(ev.actor_id || "Sistema")}</small>${ev.detail.text ? `<p>${esc(ev.detail.text)}</p>` : ""}${ev.detail.source ? `<small>${esc(ev.detail.source)}</small>` : ""}${ev.detail.quote || ev.detail.reason ? `<p>${esc(ev.detail.quote || ev.detail.reason)}</p>` : ""}${ev.detail.start ? `<p>${date(ev.detail.start)}</p>` : ""}${ev.detail.providerId ? `<small>${esc(ev.detail.providerId)}</small>` : ""}</div>`,
                )
                .join("") || "<p>Todavía no hay actividad.</p>";
          return;
        }
        case "prepare":
        case "sync": {
          const flow = action === "prepare" ? "gtm_prepare_lead" : "gtm_sync_replies";
          const inputs = {
            campaignId: key,
            campaignVersion: view.campaign.version,
            contactId: p.id,
            version: p.version,
          };
          const path = "/rooms/" + roomId;
          const { run } = await api().post(path + "/workflows/" + flow + "/runs", {
            inputs,
            idempotencyKey: [flow, key, inputs.campaignVersion, p.id, p.version, Math.floor(Date.now() / 30000)].join(
              "-",
            ),
          });
          let status = run;
          for (let n = 0; n < 8 && status.status === "running" && token === epoch; n++) {
            note("El equipo está revisando la ficha…");
            await new Promise((resolve) => setTimeout(resolve, 600));
            if (token !== epoch) return;
            status = (await api().get(path + "/runs/" + run.id)).run;
          }
          if (token !== epoch) return;
          await reload(token);
          if (status.status === "failed") throw Error(status.error?.message || "Revisá la ejecución en Flujos.");
          if (status.status === "waiting") note("Revisá las aprobaciones pendientes en la sala.");
          else if (status.status === "succeeded") note("Revisión terminada. Consultá la ficha y su historial.");
          else note("Consultá el estado en Flujos y actualizá la ficha.");
          return;
        }
        case "ghl":
          await api().post("/rooms/" + roomId + "/ghl/contacts", {
            name: p.profile.name || p.profile.company,
            email: p.email,
          });
          note("Propuesta en GHL pendiente de aprobación.");
          return;
        case "verify":
        case "cancel":
          return change(token, action);
        case "export":
          return exportFile();
        case "archive":
          if (!confirm("¿Archivar y retirar los envíos pendientes?")) return;
          return settingsChange(token, action);
        case "start":
        case "pause":
        case "restore":
          return settingsChange(token, action);
      }
      draw();
    });
  };
})();
