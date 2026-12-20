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
  let confirmations = [];
  let wakes = [];
  let busy = false;
  let errorText = "";
  let open = false;
  let contextTimer = 0;
  let wakeTimer = 0;
  let wakeRefreshId = 0;
  let draftVersion = 0;
  const recoverableDrafts = [];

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

  function canCreate() {
    return Boolean(canRead() && roomy.features?.create);
  }

  function canWake() {
    return Boolean(canRead() && roomy.features?.wake);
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

  let checkingThread = false;
  async function checkDirectorReplies() {
    if (!open || busy || checkingThread || document.hidden || !canRead()) return;
    checkingThread = true;
    const previous = messages;
    try {
      const current = threadMessages(await api.get("/roomy/me/thread?limit=50", { timeoutMs: 10000 }));
      if (!current || !open || busy || messages !== previous || current.at(-1)?.id === previous.at(-1)?.id) return;
      const board = $("roomy-messages");
      const atEnd = board.scrollHeight - board.scrollTop - board.clientHeight < 60;
      messages = current;
      drawMessages();
      if (atEnd) board.scrollTop = board.scrollHeight;
    } catch { /* Reintentar con el siguiente ciclo, sin borrar el borrador. */ }
    finally { checkingThread = false; }
  }

  function setOpen(next) {
    open = Boolean(next);
    panel.hidden = !open;
    document.body.classList.toggle("roomy-open", open);
    toggle.setAttribute("aria-expanded", String(open));
    if (!open) {
      window.clearTimeout(wakeTimer);
      wakeTimer = 0;
    }
    try { localStorage.setItem("agora.roomy.open", open ? "1" : "0"); } catch {}
    if (open) {
      void checkDirectorReplies();
      paint();
      const board = $("roomy-messages");
      if (board) board.scrollTop = board.scrollHeight;
      if (canRead()) setTimeout(() => $("roomy-input")?.focus(), 40);
    }
  }

  async function refresh() {
    const wakeRequestId = ++wakeRefreshId;
    const [meRes, threadRes, usageRes, confirmRes, wakesRes] = await Promise.all([
      api.get("/roomy/me"),
      api.get("/roomy/me/thread?limit=50"),
      api.get("/roomy/me/usage"),
      api.get("/roomy/me/confirmations"),
      api.get("/roomy/me/wakes")
    ]);
    roomy = meRes;
    messages = Array.isArray(threadRes.messages) ? threadRes.messages : [];
    usage = usageRes.usage || null;
    confirmations = Array.isArray(confirmRes.confirmations) ? confirmRes.confirmations : [];
    if (wakeRequestId === wakeRefreshId) wakes = Array.isArray(wakesRes.wakes) ? wakesRes.wakes : [];
  }

  function statusText() {
    if (!roomy) return "Cargando…";
    if (!roomy.orgEnabled) return "Roomy está apagado en esta organización.";
    if (!roomy.profile?.enabled) return "Roomy está apagado para tu cuenta.";
    if (!roomy.features?.read) return "Falta habilitar la lectura para tu cuenta.";
    if (roomy.features?.wake) return "Leo, redacto y preparo acciones. Publicar, aplicar o despertar agentes pide tu confirmación.";
    if (roomy.features?.create) return "Leo, redacto y preparo acciones. Publicar o aplicar pide tu confirmación. No despierto agentes.";
    return "Leo y resumo. Todavía no escribo en salas ni despierto agentes.";
  }

  function when(value) {
    if (!value) return "";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
  }

  function pendingConfirmations() {
    return confirmations.filter((item) => item && item.status === "pending");
  }

  function confirmationDetails(item) {
    if (!item || item.actionType !== "agent.wake") return null;
    const wake = item.wake;
    if (wake) {
      return [
        ["Agente", wake.agentName || "—"],
        ["Sala", wake.roomName || "—"],
        ["Motivo", wake.reason || "—"],
        ["Costo estimado", money(wake.estimatedCostUsd)]
      ];
    }
    const payload = item.payload || {};
    return [
      ["Agente", payload.agentId || "—"],
      ["Sala", payload.roomId || "—"],
      ["Motivo", payload.reason || item.summary || "—"],
      ["Costo estimado", money(payload.estimatedCostUsd)]
    ];
  }

  function drawConfirmations() {
    const host = $("roomy-confirmations");
    if (!host) return;
    host.replaceChildren();
    const pending = pendingConfirmations();
    host.hidden = pending.length === 0;
    for (const item of pending) {
      const card = node("section", "roomy-confirm");
      card.dataset.id = item.id;
      card.dataset.action = item.actionType || "";
      const head = node("div", "roomy-confirm-head");
      head.append(node("strong", "", item.actionType === "agent.wake" ? "Confirmar despertar" : "Confirmación pendiente"));
      head.append(node("small", "", "Vence " + when(item.expiresAt)));
      card.append(head);
      const details = confirmationDetails(item);
      if (details) {
        const list = node("dl", "roomy-confirm-details");
        for (const [label, value] of details) {
          list.append(node("dt", "", label));
          list.append(node("dd", "", value));
        }
        card.append(list);
      } else {
        card.append(node("p", "roomy-confirm-summary", item.summary || "Acción de Roomy"));
      }
      const actions = node("div", "roomy-confirm-actions");
      const ok = node("button", "roomy-confirm-ok", busy ? "Procesando…" : "Confirmar y ejecutar");
      ok.type = "button";
      ok.disabled = busy || (item.actionType === "agent.wake" ? !canWake() : !canCreate());
      ok.addEventListener("click", () => decideConfirmation(item, "confirm"));
      const cancel = node("button", "roomy-confirm-cancel", "Cancelar");
      cancel.type = "button";
      cancel.disabled = busy;
      cancel.addEventListener("click", () => decideConfirmation(item, "cancel"));
      actions.append(ok, cancel);
      card.append(actions);
      host.append(card);
    }
  }

  function wakeStatus(status) {
    switch (status) {
      case "queued": return "En cola";
      case "running": return "En curso";
      case "succeeded": return "Listo";
      case "failed": return "Falló";
      case "cancelled": return "Cancelado";
      case "proposed": return "Propuesto";
      case "pending_confirmation": return "Pendiente";
      default: return status || "—";
    }
  }

  function activeWake(wake) {
    return wake.status === "queued" || wake.status === "running";
  }

  async function refreshWakes() {
    if (!open || busy || !canRead()) return;
    const requestId = ++wakeRefreshId;
    try {
      const result = await api.get("/roomy/me/wakes");
      if (requestId !== wakeRefreshId) return;
      wakes = Array.isArray(result.wakes) ? result.wakes : [];
      drawWakes();
    } catch {
      // Conservar lo que ya se mostró. Un fallo del historial no afecta al chat.
    } finally {
      scheduleWakeRefresh();
    }
  }

  function scheduleWakeRefresh() {
    if (wakeTimer) window.clearTimeout(wakeTimer);
    wakeTimer = open && !busy && canRead() && wakes.some(activeWake)
      ? window.setTimeout(() => {
        wakeTimer = 0;
        void refreshWakes();
      }, 10000)
      : 0;
  }

  function drawWakes() {
    const details = $("roomy-wakes");
    const list = $("roomy-wakes-list");
    const status = $("roomy-wakes-status");
    details.hidden = !canRead() || (!canWake() && !wakes.length);
    const active = wakes.filter(activeWake).length;
    const pending = wakes.filter(wake => wake.status === "pending_confirmation").length;
    const recent = [...wakes.filter(activeWake), ...wakes.filter(wake => !activeWake(wake))].slice(0, 6);
    const failed = recent.filter(wake => wake.status === "failed").length;
    const labels = [
      pending && (pending + " por confirmar"),
      active && (active + " en curso"),
      failed && (failed + (failed === 1 ? " con error" : " con errores"))
    ].filter(Boolean);
    const summary = labels.join(" · ");
    if (status.textContent !== summary) status.textContent = summary;
    status.hidden = !summary;
    status.classList.toggle("has-error", failed > 0);
    list.replaceChildren();
    if (!recent.length) {
      list.append(node("p", "roomy-wakes-help", "Todavía no hay pedidos a otros agentes."));
      return;
    }
    for (const wake of recent) {
      const row = node("div", "roomy-wake");
      row.dataset.status = wake.status || "";
      const top = node("div", "roomy-wake-top");
      top.append(node("strong", "", (wake.agentName || "Agente") + " · " + (wake.roomName || "Sala")));
      top.append(node("span", "roomy-wake-status", wakeStatus(wake.status)));
      row.append(top);
      if (wake.reason) row.append(node("p", "roomy-wake-reason", wake.reason));
      const settled = ["succeeded", "failed", "cancelled"].includes(wake.status);
      const cost = settled ? "Costo real " + money(wake.actualCostUsd) : "Costo estimado " + money(wake.estimatedCostUsd);
      const meta = [when(wake.createdAt), cost, wake.errorCode].filter(Boolean);
      row.append(node("small", "roomy-wake-meta", meta.join(" · ")));
      list.append(row);
    }
  }

  async function decideConfirmation(item, decision) {
    if (busy) return;
    busy = true;
    errorText = "";
    paint();
    try {
      if (decision === "cancel") {
        await api.post("/roomy/me/confirmations/" + item.id + "/cancel", {});
      } else {
        await api.post("/roomy/me/confirmations/" + item.id + "/confirm", { payloadHash: item.payloadHash });
        await api.post("/roomy/me/confirmations/" + item.id + "/execute", { payloadHash: item.payloadHash }, { timeoutMs: 60000 });
      }
    } catch (error) {
      errorText = error?.message || "No se pudo procesar la confirmación.";
    }
    try { await refresh(); } catch {}
    busy = false;
    paint();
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
            draftChanged();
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
    const input = $("roomy-input");
    input.disabled = !canRead();
    drawComposer();
    input.placeholder = canRead()
      ? "Escribile a " + name + "…"
      : "Roomy no está habilitado para tu cuenta";
    drawConfirmations();
    drawMessages();
    drawWakes();
    scheduleWakeRefresh();
    drawUsage();
    paintContext();
    const board = $("roomy-messages");
    if (open && board) board.scrollTop = board.scrollHeight;
  }

  function drawComposer() {
    const input = $("roomy-input");
    $("roomy-send").disabled = !canRead() || busy || !input.value.trim();
    const recovery = $("roomy-recovery");
    recovery.hidden = !canRead() || recoverableDrafts.length === 0;
    const draft = recoverableDrafts[0];
    const hint = draft?.uncertain
      ? "No pude confirmar el envío. Revisá el hilo antes de volver a enviarlo."
      : "Guardé el borrador anterior.";
    $("roomy-recovery-text").textContent = input.value ? hint + " Dejá vacío el recuadro para recuperarlo." : hint;
    $("roomy-recover").disabled = Boolean(input.value) || busy;
  }

  function draftChanged() {
    draftVersion += 1;
    drawComposer();
  }

  function threadMessages(result) {
    return Array.isArray(result?.messages) ? result.messages : null;
  }

  function mergePostedMessages(result) {
    const known = new Set(messages.map(message => message.id));
    messages = [...messages, ...[result?.userMessage, result?.message].filter(message => message?.id && !known.has(message.id))].slice(-50);
  }

  async function submit() {
    if (busy || !canRead()) return;
    const input = $("roomy-input");
    const draft = { value: input.value, start: input.selectionStart, end: input.selectionEnd, direction: input.selectionDirection };
    const text = draft.value.trim();
    if (!text) return;
    const roomId = currentRoom()?.id || null;
    const known = new Set(messages.map(message => message.id));
    const version = ++draftVersion;
    busy = true;
    errorText = "";
    input.value = "";
    if (open) input.focus();
    paint();

    let result;
    try {
      result = await api.post("/roomy/me/messages", { text, roomId }, { timeoutMs: 90000 });
    } catch (error) {
      // El servidor registra el mensaje antes de esperar al modelo. Consultar el hilo
      // antes de restaurar: una respuesta fallida no significa que el envío falló.
      const current = await api.get("/roomy/me/thread?limit=50", { timeoutMs: 10000 }).then(threadMessages, () => null);
      if (current) messages = current;
      const posted = current?.find(message => message.role === "user" && !known.has(message.id)
        && message.body === text && (message.contextRoomId ?? null) === roomId);
      const responded = posted && current.some(message => message.role === "assistant" && message.turnId === posted.turnId);
      if (posted) {
        if (!responded) errorText = "Tu mensaje quedó en el hilo, pero Roomy no pudo completar la respuesta.";
      } else {
        const rejected = (error?.status >= 400 && error.status < 500)
          || (current !== null && error?.code?.startsWith("roomy_"));
        if (rejected && draftVersion === version && !input.value) {
          input.value = draft.value;
          input.setSelectionRange(draft.start, draft.end, draft.direction);
        } else {
          recoverableDrafts.push({ ...draft, uncertain: !rejected });
        }
        errorText = rejected ? (error?.message || "No se pudo enviar el mensaje.") : "No pude confirmar si el mensaje llegó.";
      }
      busy = false;
      paint();
      return;
    }

    // El POST ya terminó: aplicar su respuesta aunque fallen las lecturas auxiliares.
    mergePostedMessages(result);
    try { await refresh(); } catch {}
    busy = false;
    paint();
  }

  function bind() {
    toggle.addEventListener("click", () => setOpen(!open));
    $("roomy-close").addEventListener("click", () => setOpen(false));
    $("roomy-form").addEventListener("submit", (event) => {
      event.preventDefault();
      submit();
    });
    const input = $("roomy-input");
    input.addEventListener("input", draftChanged);
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
        event.preventDefault();
        submit();
      }
    });
    $("roomy-recover").addEventListener("click", () => {
      if (busy || input.value || !canRead()) return;
      const draft = recoverableDrafts.shift();
      if (!draft) return;
      input.value = draft.value;
      input.setSelectionRange(draft.start, draft.end, draft.direction);
      draftChanged();
      input.focus();
    });
    $("roomy-wakes").addEventListener("toggle", (event) => {
      if (event.currentTarget.open) void refreshWakes();
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && open && !document.querySelector("dialog[open]")) setOpen(false);
    });
    const nav = $("room-nav");
    if (nav && window.MutationObserver) {
      new MutationObserver(paintContext).observe(nav, { subtree: true, childList: true, attributes: true, attributeFilter: ["class", "aria-current"] });
    }
    contextTimer = window.setInterval(paintContext, 1200);
    window.setInterval(checkDirectorReplies, 8000);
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
