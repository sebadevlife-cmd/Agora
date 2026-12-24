(function () {
  "use strict";

  const Api = window.AgoraApi;
  const state = {
    roomId: null,
    data: null,
    loading: false,
    mutating: false,
    error: "",
    edit: false,
    visible: false,
    preview: false,
    requestSeq: 0,
    timer: 0,
    refreshTimer: 0
  };

  const pulseState = { roomId: null, data: null, loading: false, requestSeq: 0, timer: 0, scheduled: 0 };

  const el = () => document.getElementById("panel-view");
  const pulseEl = () => document.getElementById("top-pulse");
  const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const notify = (message) => { if (window.AgoraToast) window.AgoraToast(message); };
  const base = (roomId) => `/rooms/${encodeURIComponent(roomId)}/panel`;

  function timeAgo(value) {
    if (!value) return "";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    const diff = Date.now() - date.getTime();
    const min = Math.round(diff / 60000);
    if (min < 1) return "ahora";
    if (min < 60) return `hace ${min} min`;
    const hours = Math.round(min / 60);
    if (hours < 24) return `hace ${hours} h`;
    const days = Math.round(hours / 24);
    if (days < 7) return `hace ${days} d`;
    return date.toLocaleDateString("es-AR", { day: "numeric", month: "short" });
  }

  const toneClass = (tone) => `rp-tone-${tone || "neutral"}`;

  function metricsHtml(metrics) {
    if (!Array.isArray(metrics) || !metrics.length) return "";
    return `<div class="rp-metrics">${metrics.map((metric) => `<div class="rp-metric ${toneClass(metric.tone)}"><strong>${esc(metric.value)}</strong><span>${esc(metric.label)}</span></div>`).join("")}</div>`;
  }

  function itemsHtml(items) {
    if (!Array.isArray(items) || !items.length) return "";
    return `<ul class="rp-list">${items.map((item) => {
      const subtitle = item.subtitle ? `<small>${esc(item.subtitle)}</small>` : "";
      const badge = item.badge ? `<span class="rp-pill ${toneClass(item.tone)}">${esc(item.badge)}</span>` : "";
      const time = item.at ? `<time datetime="${esc(item.at)}">${esc(timeAgo(item.at))}</time>` : "";
      return `<li><div class="rp-item-main"><strong>${esc(item.title)}</strong>${subtitle}</div><div class="rp-item-side">${badge}${time}</div></li>`;
    }).join("")}</ul>`;
  }

  function genericBody(data) {
    const hasItems = Array.isArray(data.items) && data.items.length > 0;
    const empty = data.empty && !hasItems ? `<p class="rp-empty">${esc(data.empty)}</p>` : "";
    const note = data.note ? `<p class="rp-note">${esc(data.note)}</p>` : "";
    return `${metricsHtml(data.metrics)}${itemsHtml(data.items)}${empty}${note}`;
  }

  function serversBody(widget) {
    const data = widget.data || {};
    const canManage = Boolean(state.data?.canManage);
    const servers = Array.isArray(data.servers) ? data.servers : [];
    const details = el()?.querySelector(`details.rp-add-server[data-widget="${widget.id}"]`);
    const open = Boolean(details?.open);
    const list = servers.length
      ? `<ul class="rp-servers">${servers.map((server) => {
          const tone = !server.enabled ? "neutral" : server.keyStored ? "ok" : "warn";
          const label = !server.enabled ? "Deshabilitado" : server.keyStored ? "Clave cargada" : "Falta clave";
          const toggle = canManage
            ? `<button type="button" class="rp-mini" data-rp="toggle-server" data-host="${esc(server.id)}" data-enabled="${server.enabled ? "0" : "1"}">${server.enabled ? "Deshabilitar" : "Habilitar"}</button>`
            : "";
          return `<li data-server="${esc(server.id)}"><div class="rp-item-main"><strong>${esc(server.label || server.id)}</strong><small>${esc(server.user)}@${esc(server.address)}:${esc(server.port)} · ${esc(server.id)} · bóveda: ${esc(server.secretName)}</small></div><div class="rp-item-side"><span class="rp-pill ${toneClass(tone)}">${esc(label)}</span>${toggle}</div></li>`;
        }).join("")}</ul>`
      : "";
    const empty = !servers.length && data.empty ? `<p class="rp-empty">${esc(data.empty)}</p>` : "";
    const note = data.note ? `<p class="rp-note">${esc(data.note)}</p>` : "";
    const form = canManage
      ? `<details class="rp-add-server" data-widget="${widget.id}"${open ? " open" : ""}><summary>Conectar servidor</summary>
          <form data-rp-form="server" class="rp-form" autocomplete="off">
            <div class="rp-form-row"><label>Identificador<input name="host" required maxlength="40" placeholder="odoo-ised"></label><label>Nombre visible<input name="label" maxlength="120" placeholder="Odoo de ISED"></label></div>
            <div class="rp-form-row"><label>Dirección o IP<input name="address" required maxlength="253" placeholder="odoo.ised.es"></label><label class="rp-port">Puerto<input name="port" type="number" min="1" max="65535" value="22"></label></div>
            <div class="rp-form-row"><label>Usuario SSH<input name="user" required maxlength="32" placeholder="root"></label><label>Secreto en la bóveda<input name="secretName" maxlength="63" placeholder="ssh.odoo_ised"></label></div>
            <label>Huella known_hosts (opcional)<textarea name="knownHosts" rows="2" maxlength="4000" placeholder="Si lo dejás vacío se toma con ssh-keyscan."></textarea></label>
            <p class="rp-hint">La clave privada no se pega acá: cargala en Administración → Bóveda con el nombre del secreto. El identificador se usa como usuario SSH en hosts nuevos si no indicás otro.</p>
            <div class="rp-form-actions"><button type="submit" class="rp-btn rp-primary">Agregar servidor</button></div>
          </form>
        </details>`
      : `<p class="rp-hint">Sólo quien es dueño de la sala puede conectar o deshabilitar servidores.</p>`;
    return `${metricsHtml(data.metrics)}${list}${empty}${note}${form}`;
  }

  function controlsBody(widget) {
    const controls = widget.data?.controls || {};
    const canEdit = Boolean(state.data?.canEdit);
    const dis = canEdit ? "" : " disabled";
    const check = (name, label) => `<label class="rp-check"><input type="checkbox" name="${name}"${controls[name] ? " checked" : ""}${dis}><span>${label}</span></label>`;
    const save = canEdit
      ? `<div class="rp-form-actions"><button type="submit" class="rp-btn rp-primary">Guardar controles</button></div>`
      : `<p class="rp-hint">Sólo lectura: necesitás permiso de escritura en la sala.</p>`;
    const note = widget.data?.note ? `<p class="rp-note">${esc(widget.data.note)}</p>` : "";
    return `<form data-rp-form="controls" data-widget="${esc(widget.id)}" class="rp-controls">
      <fieldset><legend>Chequeos</legend>
        ${check("health", "Salud y rendimiento (cada 5 min)")}
        ${check("network", "Red y accesos (cada hora)")}
        ${check("audit", "Auditoría y backups (diario, 06:00)")}
        ${check("forensic", "Captura forense automática ante intrusión")}
      </fieldset>
      <fieldset><legend>Alertas</legend>
        ${check("inApp", "Avisos en este panel")}
        ${check("email", "Email (Brevo)")}
        ${check("webhook", "Webhook firmado")}
      </fieldset>
      <label class="rp-disk">Umbral de disco (%)<input name="diskPct" type="number" min="50" max="99" value="${esc(controls.diskPct ?? 92)}"${dis}></label>
      ${save}
      ${note}
    </form>`;
  }

  function widgetBody(widget) {
    if (widget.kind === "servers") return serversBody(widget);
    if (widget.kind === "cti.rules") return controlsBody(widget);
    return genericBody(widget.data || {});
  }

  function cardHtml(widget) {
    const editing = state.edit && state.data?.canEdit;
    const remove = editing
      ? `<button type="button" class="rp-icon" data-rp="remove-widget" data-widget="${esc(widget.id)}" aria-label="Quitar ${esc(widget.title)}" title="Quitar widget">×</button>`
      : "";
    return `<article class="rp-card rp-${esc(widget.size || "md")}" data-widget="${esc(widget.id)}" data-kind="${esc(widget.kind)}">
      <header class="rp-card-head"><h3>${esc(widget.title)}</h3><div class="rp-card-tools">${remove}</div></header>
      <div class="rp-card-body">${widgetBody(widget)}</div>
    </article>`;
  }

  function render() {
    const root = el();
    if (!root) return;
    if (!state.visible) { root.hidden = true; return; }
    root.hidden = false;
    const data = state.data;
    if (!data) {
      root.innerHTML = state.error
        ? `<div class="rp-head"><div class="rp-title"><h2>Panel de mando</h2></div><div class="rp-actions"><button type="button" class="rp-btn" data-rp="refresh">Reintentar</button></div></div><div class="rp-banner" role="alert">${esc(state.error)}</div>`
        : `<p class="rp-loading" role="status">Cargando el panel de la sala…</p>`;
      return;
    }
    const canEdit = Boolean(data.canEdit);
    const editing = state.edit && canEdit;
    const catalog = Array.isArray(data.catalog) ? data.catalog : [];
    const addable = catalog.filter((item) => !item.added);
    const addPanel = editing
      ? `<section class="rp-add" aria-label="Agregar widgets">
          <div class="rp-add-head"><h3>Agregar widget</h3><button type="button" class="rp-btn" data-rp="reset">Restablecer plantilla</button></div>
          <div class="rp-catalog">${addable.length
            ? addable.map((item) => `<button type="button" class="rp-catalog-item" data-rp="add-widget" data-kind="${esc(item.kind)}"><strong>${esc(item.label)}</strong><span>${esc(item.description)}</span></button>`).join("")
            : `<p class="rp-empty">Ya agregaste todos los widgets disponibles para esta sala.</p>`}</div>
          <p class="rp-hint">También podés pedirlo en el chat: «agregá un widget de servidores», «quitá tareas», «poné el umbral de disco en 92».</p>
        </section>`
      : "";
    const widgets = Array.isArray(data.widgets) ? data.widgets : [];
    const emptyPanel = widgets.length === 0
      ? `<p class="rp-empty rp-empty-panel">El panel está vacío.${canEdit ? " Activá Configurar para agregar widgets o restablecé la plantilla." : ""}</p>`
      : "";
    const banner = state.error ? `<div class="rp-banner" role="alert">${esc(state.error)}</div>` : "";
    const previewNote = state.preview ? " · vista previa · hacé clic en Panel para fijarlo" : "";
    root.innerHTML = `<div class="rp-head">
        <div class="rp-title"><h2>Panel de mando</h2><p>${esc(data.room.packLabel || "Sala")} · ${esc(data.room.name)}${previewNote}</p></div>
        <div class="rp-actions">
          <button type="button" class="rp-btn" data-rp="refresh" title="Actualizar datos">Actualizar</button>
          ${canEdit ? `<button type="button" class="rp-btn${editing ? " is-on" : ""}" data-rp="edit" aria-pressed="${editing}">${editing ? "Listo" : "Configurar"}</button>` : ""}
        </div>
      </div>
      ${banner}
      ${addPanel}
      ${emptyPanel}
      <div class="rp-grid">${widgets.map(cardHtml).join("")}</div>`;
  }

  function apply(data) {
    state.data = data;
    state.error = "";
    if (data && data.canEdit === false) state.edit = false;
    render();
  }

  async function load(silent) {
    if (!state.roomId || state.loading) return;
    const active = document.activeElement;
    if (silent && el()?.contains(active) && /^(INPUT|TEXTAREA|SELECT)$/.test(active?.tagName || "")) return;
    const roomId = state.roomId;
    const seq = ++state.requestSeq;
    state.loading = true;
    if (!silent && !state.data) render();
    try {
      const data = await Api.api.get(base(roomId));
      if (seq !== state.requestSeq || state.roomId !== roomId) return;
      state.loading = false;
      apply(data);
    } catch (error) {
      if (seq !== state.requestSeq || state.roomId !== roomId) return;
      state.loading = false;
      state.error = error?.message || "No pudimos cargar el panel de la sala.";
      render();
    }
  }

  async function mutate(request, okMessage) {
    if (state.mutating) return false;
    state.mutating = true;
    try {
      const data = await request();
      state.error = "";
      if (data) apply(data);
      else await load(false);
      void loadPulse(true);
      if (okMessage) notify(okMessage);
      return true;
    } catch (error) {
      const message = error?.message || "No se pudo guardar el cambio.";
      state.error = message;
      notify(message);
      return false;
    } finally {
      state.mutating = false;
    }
  }

  async function onClick(event) {
    const button = event.target.closest("[data-rp]");
    if (!button) return;
    const action = button.dataset.rp;
    if (action === "refresh") { void load(false); return; }
    if (action === "edit") { state.edit = !state.edit; render(); return; }
    if (action === "reset") {
      if (!window.confirm("¿Restablecer el panel a la plantilla de la sala? Se quitan los widgets que agregaste.")) return;
      button.disabled = true;
      const ok = await mutate(() => Api.api.post(`${base(state.roomId)}/reset`, {}), "Panel restablecido.");
      if (!ok) button.disabled = false;
      return;
    }
    if (action === "add-widget") {
      button.disabled = true;
      const ok = await mutate(() => Api.api.post(`${base(state.roomId)}/widgets`, { kind: button.dataset.kind }), "Widget agregado.");
      if (!ok) button.disabled = false;
      return;
    }
    if (action === "remove-widget") {
      button.disabled = true;
      const ok = await mutate(() => Api.api.del(`${base(state.roomId)}/widgets/${encodeURIComponent(button.dataset.widget)}`), "Widget quitado.");
      if (!ok) button.disabled = false;
      return;
    }
    if (action === "toggle-server") {
      button.disabled = true;
      const ok = await mutate(
        () => Api.api.put(`${base(state.roomId)}/servers/${encodeURIComponent(button.dataset.host)}`, { enabled: button.dataset.enabled === "1" }),
        "Servidor actualizado."
      );
      if (!ok) button.disabled = false;
    }
  }

  async function onSubmit(event) {
    const form = event.target.closest("form[data-rp-form]");
    if (!form) return;
    event.preventDefault();
    const submit = form.querySelector("button[type=submit]");
    if (form.dataset.rpForm === "server") {
      const data = new FormData(form);
      const payload = {
        host: String(data.get("host") || "").trim(),
        address: String(data.get("address") || "").trim(),
        user: String(data.get("user") || "").trim(),
        port: Number(data.get("port") || 22)
      };
      const label = String(data.get("label") || "").trim();
      const secretName = String(data.get("secretName") || "").trim();
      const knownHosts = String(data.get("knownHosts") || "").trim();
      if (label) payload.label = label;
      if (secretName) payload.secretName = secretName;
      if (knownHosts) payload.knownHosts = knownHosts;
      if (submit) submit.disabled = true;
      const ok = await mutate(() => Api.api.post(`${base(state.roomId)}/servers`, payload), "Servidor agregado. Cargá la clave privada en la bóveda con el nombre del secreto.");
      if (!ok && submit) submit.disabled = false;
      return;
    }
    if (form.dataset.rpForm === "controls") {
      const data = new FormData(form);
      const config = {
        health: data.get("health") === "on",
        network: data.get("network") === "on",
        audit: data.get("audit") === "on",
        forensic: data.get("forensic") === "on",
        inApp: data.get("inApp") === "on",
        email: data.get("email") === "on",
        webhook: data.get("webhook") === "on",
        diskPct: Number(data.get("diskPct") || 92)
      };
      if (submit) submit.disabled = true;
      const ok = await mutate(
        () => Api.api.put(`${base(state.roomId)}/widgets/${encodeURIComponent(form.dataset.widget)}`, { config }),
        "Controles guardados."
      );
      if (!ok && submit) submit.disabled = false;
    }
  }

  function startPolling() {
    if (state.timer) return;
    state.timer = setInterval(() => { if (state.visible) void load(true); }, 20000);
  }

  function stopPolling() {
    clearInterval(state.timer);
    state.timer = 0;
  }

  /**
   * La llama app.js en cada renderChat. visible = panel fijado o vista previa
   * por hover; preview = sólo vista previa (todavía no está fijado como pestaña).
   */
  function show(roomId, options = {}) {
    showPulse(roomId || null);
    const visible = Boolean(options.visible);
    const preview = Boolean(options.preview);
    if (!visible) {
      state.visible = false;
      state.preview = false;
      stopPolling();
      const root = el();
      if (root) root.hidden = true;
      return;
    }
    const changedRoom = roomId !== state.roomId;
    const wasVisible = state.visible;
    const previewChanged = state.preview !== preview;
    if (changedRoom) {
      state.roomId = roomId;
      state.data = null;
      state.error = "";
      state.edit = false;
      state.loading = false;
      state.requestSeq += 1;
    }
    state.visible = true;
    state.preview = preview;
    if (changedRoom || !state.data) {
      if (!state.loading) void load(false);
      else render();
    } else {
      if (previewChanged || !wasVisible) render();
      if (!wasVisible) void load(true);
    }
    startPolling();
  }

  /** Eventos SSE de la sala: refresca los datos sin pisar un formulario en uso. */
  function notifyRoom(roomId, event) {
    const type = String(event?.type || "");
    if (roomId && roomId === pulseState.roomId && /^(alert\.|tool\.approval_|desk\.updated|room\.panel_updated|snapshot)/.test(type)) {
      clearTimeout(pulseState.scheduled);
      pulseState.scheduled = setTimeout(() => { if (pulseState.roomId === roomId) void loadPulse(true); }, 450);
    }
    if (!state.visible || roomId !== state.roomId) return;
    if (!/^(message\.created|desk\.updated|alert\.|tool\.approval_|room\.member_|artifact\.|room\.panel_updated|snapshot)/.test(type)) return;
    clearTimeout(state.refreshTimer);
    state.refreshTimer = setTimeout(() => { void load(true); }, type === "message.created" ? 1500 : 500);
  }

  // --- Pulso de la barra superior ------------------------------------------------

  function renderPulse() {
    const root = pulseEl();
    if (!root) return;
    const data = pulseState.data;
    if (!pulseState.roomId || !data) {
      root.hidden = true;
      root.replaceChildren();
      return;
    }
    const services = Array.isArray(data.services) ? data.services : [];
    const emergency = data.emergency?.active && Number(data.emergency.count) > 0 ? data.emergency : null;
    if (!services.length && !emergency) {
      root.hidden = true;
      root.replaceChildren();
      return;
    }
    let html = "";
    if (emergency) {
      const first = emergency.alerts?.[0] || { title: "Hay una emergencia en la sala." };
      const extra = Math.max(0, Number(emergency.count) - 1);
      const detail = first.detail || first.needed || "";
      html += `<div class="tp-emergency" role="alert" aria-live="assertive">
        <span class="tp-beacon" aria-hidden="true"></span>
        <span class="tp-emergency-kicker">Emergencia${extra > 0 ? ` +${extra}` : ""}</span>
        <span class="tp-emergency-copy" title="${esc([first.title, detail].filter(Boolean).join(" — "))}">
          <strong>${esc(first.title || "Emergencia en la sala")}</strong>${detail ? `<small>${esc(detail)}</small>` : ""}
        </span>
        <button type="button" class="tp-emergency-open" data-tp="notices">Ver aviso</button>
      </div>`;
    }
    if (services.length) {
      const shown = services.slice(0, 4);
      const rest = services.length - shown.length;
      const summary = services.map((service) => `${service.label}: ${service.detail}`).join("; ");
      const dots = shown.map((service) =>
        `<span class="tp-service tp-${esc(service.state || "off")}" title="${esc(`${service.label}: ${service.detail || ""}`)}"><span class="tp-dot" aria-hidden="true"></span><span class="tp-name">${esc(service.label)}</span></span>`
      ).join("") + (rest > 0 ? `<span class="tp-rest">+${rest}</span>` : "");
      if (data.serversInPanel) {
        html += `<button type="button" class="tp-services" data-tp="panel" title="${esc(summary)}" aria-label="Servicios supervisados: ${esc(summary)}. Abrir el panel.">${dots}</button>`;
      } else {
        html += `<div class="tp-services" title="${esc(summary)}" aria-label="Servicios supervisados: ${esc(summary)}">${dots}</div>`;
      }
    }
    root.innerHTML = html;
    root.hidden = false;
  }

  async function loadPulse(silent) {
    const roomId = pulseState.roomId;
    if (!roomId || pulseState.loading) return;
    const seq = ++pulseState.requestSeq;
    pulseState.loading = true;
    try {
      const data = await Api.api.get(`${base(roomId)}/pulse`);
      if (seq !== pulseState.requestSeq || pulseState.roomId !== roomId) return;
      pulseState.loading = false;
      const changed = JSON.stringify(data) !== JSON.stringify(pulseState.data);
      pulseState.data = data;
      if (changed || !silent) renderPulse();
    } catch {
      if (seq !== pulseState.requestSeq || pulseState.roomId !== roomId) return;
      pulseState.loading = false;
      if (!pulseState.data) {
        const root = pulseEl();
        if (root) { root.hidden = true; root.replaceChildren(); }
      }
    }
  }

  function showPulse(roomId) {
    const root = pulseEl();
    if (!root) return;
    if (!roomId) {
      pulseState.roomId = null;
      pulseState.data = null;
      pulseState.loading = false;
      pulseState.requestSeq += 1;
      clearTimeout(pulseState.scheduled);
      clearInterval(pulseState.timer);
      pulseState.timer = 0;
      root.hidden = true;
      root.replaceChildren();
      return;
    }
    if (pulseState.roomId !== roomId) {
      pulseState.roomId = roomId;
      pulseState.data = null;
      pulseState.loading = false;
      pulseState.requestSeq += 1;
      root.hidden = true;
      root.replaceChildren();
      void loadPulse(false);
    } else if (pulseState.data) {
      renderPulse();
    } else if (!pulseState.loading) {
      void loadPulse(false);
    }
    if (!pulseState.timer) {
      pulseState.timer = setInterval(() => { if (pulseState.roomId && !document.hidden) void loadPulse(true); }, 20000);
    }
  }

  function onPulseClick(event) {
    const button = event.target.closest("[data-tp]");
    if (!button) return;
    if (button.dataset.tp === "notices") document.querySelector(".approval-trigger")?.click();
    if (button.dataset.tp === "panel") document.getElementById("tab-panel")?.click();
  }

  function init() {
    const root = el();
    if (!root) return;
    root.addEventListener("click", onClick);
    root.addEventListener("submit", onSubmit);
    pulseEl()?.addEventListener("click", onPulseClick);
  }

  window.AgoraPanel = { show, notify: notifyRoom, refresh: () => { void load(true); }, pulse: () => { void loadPulse(true); }, state };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
