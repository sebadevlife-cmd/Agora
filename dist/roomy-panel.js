(function bootRoomyPanel() {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const panel = $("roomy-panel");
  const toggle = $("roomy-toggle");
  if (!panel || !toggle || !window.AgoraApi) return;

  let api = null;
  let roomy = null;
  let usage = null;
  let messages = [];
  let busy = false;
  let errorText = "";
  let open = false;
  let contextTimer = 0;

  function node(tag, className, text) {
    const item = document.createElement(tag);
    if (className) item.className = className;
    if (text !== undefined) item.textContent = text;
    return item;
  }

  function money(value) {
    const amount = Number(value || 0);
    return "US$ " + amount.toFixed(amount > 0 && amount < 0.01 ? 4 : 2);
  }

  function canRead() {
    return Boolean(roomy && roomy.orgEnabled && roomy.profile?.enabled && roomy.features?.read);
  }

  function currentRoom() {
    const link = document.querySelector("#room-nav .room-link.current[data-id]");
    if (!link) return null;
    const label = link.querySelector(".rail-label");
    return { id: link.dataset.id, name: (label?.textContent || "Sala").trim() };
  }

  function paintContext() {
    const host = $("roomy-context");
    if (!host) return;
    const room = currentRoom();
    host.textContent = room ? "Mira " + room.name : "Sin sala abierta";
  }

  function setOpen(next) {
    open = Boolean(next);
    panel.hidden = !open;
    document.body.classList.toggle("roomy-open", open);
    toggle.setAttribute("aria-expanded", String(open));
    try { localStorage.setItem("agora.roomy.open", open ? "1" : "0"); } catch {}
    if (open) {
      paint();
      const board = $("roomy-messages");
      if (board) board.scrollTop = board.scrollHeight;
      if (canRead()) setTimeout(() => $("roomy-input")?.focus(), 40);
    }
  }

  async function refresh() {
    const [meRes, threadRes, usageRes] = await Promise.all([
      api.get("/roomy/me"),
      api.get("/roomy/me/thread?limit=50"),
      api.get("/roomy/me/usage")
    ]);
    roomy = meRes;
    messages = Array.isArray(threadRes.messages) ? threadRes.messages : [];
    usage = usageRes.usage || null;
  }

  function statusText() {
    if (!roomy) return "Cargando…";
    if (!roomy.orgEnabled) return "Roomy está apagado en esta organización.";
    if (!roomy.profile?.enabled) return "Roomy está apagado para tu cuenta.";
    if (!roomy.features?.read) return "Falta habilitar la lectura para tu cuenta.";
    return "Leo y resumo. Todavía no escribo en salas ni despierto agentes.";
  }

  function drawMessages() {
    const board = $("roomy-messages");
    if (!board) return;
    board.replaceChildren();
    if (!messages.length) {
      const empty = node("div", "roomy-empty");
      empty.append(node("strong", "", canRead() ? "¿Qué necesitás?" : "Todavía no hay conversación."));
      empty.append(node("p", "", canRead()
        ? "Preguntame por salas, tareas, chats, estado o cuota. También puedo resumir una conversación."
        : "Cuando administración habilite Roomy para tu cuenta, el panel queda listo acá."));
      if (canRead()) {
        const chips = node("div", "roomy-chips");
        ["¿Cómo está todo?", "¿Qué salas tengo?", "¿Cuánta cuota me queda?"].forEach((text) => {
          const button = node("button", "roomy-chip", text);
          button.type = "button";
          button.addEventListener("click", () => {
            const input = $("roomy-input");
            if (!input) return;
            input.value = text;
            input.focus();
          });
          chips.append(button);
        });
        empty.append(chips);
      }
      board.append(empty);
      return;
    }
    for (const message of messages) {
      if (!message || !message.body) continue;
      const row = node("article", "roomy-msg " + (message.role === "user" ? "is-user" : message.role === "assistant" ? "is-assistant" : "is-event"));
      row.dataset.role = message.role || "assistant";
      const who = message.role === "user" ? "Vos" : message.role === "assistant" ? (roomy?.settings?.name || "Roomy") : "Roomy";
      row.append(node("div", "roomy-msg-who", who));
      row.append(node("div", "roomy-msg-body", message.body));
      board.append(row);
    }
  }

  function drawUsage() {
    const host = $("roomy-quota");
    if (!host) return;
    host.replaceChildren();
    if (!usage) return;
    const count = Number(usage.lastHourReplies ?? usage.lastHourCalls ?? 0);
    const left = Math.max(0, Number(usage.limits?.hourlyReplyLimit ?? 0) - count);
    host.append(node("span", "", left + " respuestas disponibles esta hora"));
    host.append(node("span", "", money(usage.todayCostUsd) + " de " + money(usage.limits?.dailyCostLimitUsd) + " hoy"));
  }

  function paint() {
    if (!panel) return;
    const name = roomy?.settings?.name || "Roomy";
    $("roomy-name").textContent = name;
    $("roomy-status").textContent = statusText();
    $("roomy-error").textContent = errorText;
    $("roomy-error").hidden = !errorText;
    const activity = $("roomy-activity");
    activity.textContent = busy ? "Pensando…" : "";
    activity.hidden = !busy;
    const ready = canRead() && !busy;
    const input = $("roomy-input");
    const send = $("roomy-send");
    input.disabled = !canRead();
    send.disabled = !ready;
    input.placeholder = canRead()
      ? "Escribile a " + name + "…"
      : "Roomy no está habilitado para tu cuenta";
    drawMessages();
    drawUsage();
    paintContext();
    const board = $("roomy-messages");
    if (open && board) board.scrollTop = board.scrollHeight;
  }

  async function submit() {
    if (busy || !canRead()) return;
    const input = $("roomy-input");
    const text = input.value.trim();
    if (!text) return;
    busy = true;
    errorText = "";
    paint();
    const room = currentRoom();
    try {
      await api.post("/roomy/me/messages", { text, roomId: room?.id || null }, { timeoutMs: 90000 });
      input.value = "";
      await refresh();
    } catch (error) {
      try { await refresh(); } catch {}
      errorText = error?.message || "Roomy no pudo responder. Probá de nuevo en un momento.";
    } finally {
      busy = false;
      paint();
      if (canRead()) input.focus();
    }
  }

  function bind() {
    toggle.addEventListener("click", () => setOpen(!open));
    $("roomy-close").addEventListener("click", () => setOpen(false));
    $("roomy-form").addEventListener("submit", (event) => {
      event.preventDefault();
      submit();
    });
    $("roomy-input").addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        submit();
      }
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && open && !document.querySelector("dialog[open]")) setOpen(false);
    });
    const nav = $("room-nav");
    if (nav && window.MutationObserver) {
      new MutationObserver(paintContext).observe(nav, { subtree: true, childList: true, attributes: true, attributeFilter: ["class", "aria-current"] });
    }
    contextTimer = window.setInterval(paintContext, 1200);
  }

  async function boot() {
    try {
      const detected = await window.AgoraApi.detect();
      if (detected.mode !== "live" || !detected.me?.user) return;
      api = window.AgoraApi.api;
      toggle.hidden = false;
      bind();
      await refresh();
      try { open = localStorage.getItem("agora.roomy.open") === "1"; } catch { open = false; }
      setOpen(open);
    } catch (error) {
      toggle.hidden = true;
      window.clearInterval(contextTimer);
    }
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot, { once: true });
  else boot();
})();
