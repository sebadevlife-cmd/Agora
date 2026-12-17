(async function bootAgora() {
  "use strict";
  const Api = window.AgoraApi;
  const $ = id => document.getElementById(id);
  const t = (key, vars) => window.AgoraI18n?.text(key, vars) ?? key;
  const brandMotionKey = "agora.pauseBrand";
  let pauseBrand = false;
  try { pauseBrand = localStorage.getItem(brandMotionKey) === "1"; } catch {}
  $("app").classList.toggle("pause-brand", pauseBrand);
  const motionPreferenceKey = "agora.reduceMotion";
  let reduceMotion = false;
  try { reduceMotion = localStorage.getItem(motionPreferenceKey) === "1"; } catch {}
  $("app").classList.toggle("reduce-chat-motion", reduceMotion);
  const sidebarIntroKey = "agora.sidebarIntro";
  const sidebarRail = window.matchMedia("(min-width: 931px) and (hover: hover) and (pointer: fine)");
  const sidebar = $("sidebar");
  function setSidebarRail(collapsed) {
    if (!sidebarRail.matches) {
      document.documentElement.classList.remove("sidebar-collapsed");
      sidebar.setAttribute("aria-expanded", "true");
      return;
    }
    document.documentElement.classList.toggle("sidebar-collapsed", collapsed);
    sidebar.setAttribute("aria-expanded", collapsed ? "false" : "true");
    if (collapsed) {
      try { sessionStorage.setItem(sidebarIntroKey, "1"); } catch {}
    }
  }
  sidebar.setAttribute("aria-expanded", document.documentElement.classList.contains("sidebar-collapsed") ? "false" : "true");
  function setRailMenu(open) {
    const menu = $("rail-menu");
    const profile = sidebar.querySelector(".profile");
    if (!menu || !profile) return;
    menu.hidden = !open;
    profile.setAttribute("aria-expanded", String(open));
    if (!open) {
      const pop = $("workspace-pop");
      if (pop) {
        pop.hidden = true;
        sidebar.querySelector(".workspace")?.setAttribute("aria-expanded", "false");
      }
    }
  }
  sidebarRail.addEventListener("change", () => {
    let introduced = false;
    try { introduced = sessionStorage.getItem(sidebarIntroKey) === "1"; } catch {}
    setSidebarRail(sidebarRail.matches && introduced);
  });

  const roomLooks = new Map([
    ["forma", [218, "drift"]], ["marketing", [25, "ribbons"]],
    ["producto", [166, "pebbles"]], ["finanzas", [45, "canopy"]],
    ["tecnologia", [191, "crossing"]], ["marca", [310, "petals"]],
    ["web", [261, "rings"]]
  ]);
  const roomPatterns = ["drift", "ribbons", "pebbles", "canopy", "crossing", "petals", "rings"];
  function applyRoomLook(room) {
    const key = room.slug || room.id;
    let hash = 2166136261;
    for (const char of key) hash = Math.imul(hash ^ char.codePointAt(0), 16777619);
    const seed = hash >>> 0;
    const [hue, pattern] = roomLooks.get(key) ?? [seed % 360, roomPatterns[(seed >>> 9) % roomPatterns.length]];
    const history = $("messages").parentElement;
    const main = document.querySelector(".main");
    history.style.setProperty("--chat-hue", hue);
    if (main) main.style.setProperty("--chat-hue", hue);
    history.dataset.pattern = pattern;
  }
  let roomPulseTimer = 0;
  function pulseRoomFrame() {
    const main = document.querySelector(".main");
    if (!main || viewingHome) return;
    main.classList.remove("room-pulse");
    void main.offsetWidth;
    main.classList.add("room-pulse");
    clearTimeout(roomPulseTimer);
    roomPulseTimer = setTimeout(() => main.classList.remove("room-pulse"), 5000);
  }
  const esc = value => String(value ?? "").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  const icons = {
    "layers-3":'<path d="m12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5M3 16l9 5 9-5"/>',
    "panels-top-left":'<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M9 9v11"/>',
    "panel-left":'<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>',
    "chevrons-up-down":'<path d="m8 9 4-4 4 4m-8 6 4 4 4-4"/>',
    "chevron-down":'<path d="m6 9 6 6 6-6"/>',"chevron-right":'<path d="m9 6 6 6-6 6"/>',"chevron-left":'<path d="m15 6-6 6 6 6"/>',
    "search":'<circle cx="10.5" cy="10.5" r="6.6"/><path d="m16 16 5 5"/>',
    "x":'<path d="m6 6 12 12M18 6 6 18"/>',"plus":'<path d="M12 5v14M5 12h14"/>',
    "circle-help":'<circle cx="12" cy="12" r="9"/><path d="M9.6 9a2.6 2.6 0 0 1 5 .9c0 1.7-2.6 2.2-2.6 4M12 17h.01"/>',
    "user-round-plus":'<circle cx="9" cy="8" r="3.4"/><path d="M2 20c0-4 3-6 7-6 3 0 5.3 1 6.3 3M18 8v6m-3-3h6"/>',
    "message-square":'<path d="M21 14a2 2 0 0 1-2 2H9l-5 4v-4H3V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
    "paperclip":'<path d="m8 13 6.6-6.6a2.5 2.5 0 0 1 3.5 3.5L10.3 18a4.6 4.6 0 1 1-6.5-6.5l8.5-8.4a3.7 3.7 0 0 1 5.2 0"/>',
    "arrow-up":'<path d="M12 19V5m-7 7 7-7 7 7"/>',"arrow-up-right":'<path d="M6 18 18 6M7 6h11v11"/>',
    "corner-down-left":'<path d="M20 5v6a3 3 0 0 1-3 3H4m5-5-5 5 5 5"/>',
    "megaphone":'<path d="m3 10 13-5v14L3 14v-4Zm2 5 2 5h3l-2-4M20 9c2 1 2 5 0 6"/>',
    "box":'<path d="m12 2 9 5v10l-9 5-9-5V7l9-5Zm-9 5 9 5 9-5m-9 5v10m-5-17 9 5"/>',
    "chart":'<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 16v-3m5 3V9m5 7V7"/>',
    "folder":'<path d="M3 6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
    "hash":'<path d="m10 3-4 18m12-18-4 18M4 9h17M3 15h17"/>',
    "orbit":'<circle cx="12" cy="12" r="8.2"/><ellipse cx="12" cy="12" rx="3.2" ry="11" transform="rotate(48 12 12)"/><path d="m4 8 15 7"/>',
    "shapes":'<path d="m8 3 5 8H3z"/><circle cx="16.5" cy="16" r="4.5"/><path d="M4 15h5v6H4z"/>',
    "globe":'<circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="4" ry="9"/><path d="M3 12h18"/>',
    "image":'<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8" cy="8" r="1.2"/><path d="m3 17 5-5 3 3 4-5 6 8"/>',
    "file-text":'<path d="M5 3h10l4 4v14H5zM14 3v5h5M8 12h8m-8 4h6"/>',
    "maximize-2":'<path d="M14 3h7v7m0-7-7 7M10 21H3v-7m0 7 7-7"/>',
    "pencil":'<path d="m4 15-1 6 6-1L20 9l-5-5zM13 6l5 5"/>',
    "history":'<path d="M3 11a9 9 0 1 1 2.7 7M3 5v6h6m3-4v5l3 2"/>',
    "check":'<path d="m4 12 5 5 11-11"/>',"sparkles":'<path d="m10 3 2 5.2 5 2-5 2-2 5-2-5-5-2 5-2zM18 14l1 3 3 1-3 1-1 3-1-3-3-1 3-1z"/>',
    "building-2":'<path d="M4 21V6l10-3v18m0-12h6v12M2 21h20M8 8h2m-2 5h2m-2 4h2"/>',
    "clock":'<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    "messages-square":'<path d="M3 3h14v10H8l-5 4zM10 17h7l4 4V8"/>',
    "download":'<path d="M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5"/>',
    "heart":'<path d="M12 20s-7-4.4-9-9a4.8 4.8 0 0 1 9-3 4.8 4.8 0 0 1 9 3c-2 4.6-9 9-9 9z"/>',
    "video":'<rect x="2" y="6" width="14" height="12" rx="2"/><path d="m16 10 6-3v10l-6-3"/>',
    "workflow":'<rect x="3" y="3" width="7" height="6" rx="1.5"/><rect x="14" y="15" width="7" height="6" rx="1.5"/><path d="M6.5 9v3a3 3 0 0 0 3 3h4.5"/>',
    "wrench":'<path d="M14.7 6.3a4 4 0 0 0 5 5L21 13l-8 8-3-3 8-8-1.3-1.3a4 4 0 0 0-5-5l2.6 2.6-2.1 2.1z" transform="translate(-2 -1)"/>',
    "bot":'<rect x="4" y="8" width="16" height="12" rx="3"/><path d="M12 4v4M9 13h.01M15 13h.01M9 17h6"/>',
    "hard-drive":'<path d="M3 13h18v6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1zM5.5 5h13L21 13H3z"/><path d="M7 16.5h.01M11 16.5h6"/>',
    "menu":'<path d="M4 7h16M4 12h16M4 17h16"/>',"log-out":'<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4m7 14 5-5-5-5m5 5H9"/>',
    "upload":'<path d="M12 21V9m-5 5 5-5 5 5M4 8V3h16v5"/>',"trash":'<path d="M4 7h16M10 11v6m4-6v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
    "share":'<path d="M4 12v7h16v-7M12 3v12m-4-8 4-4 4 4"/>',"play":'<path d="m7 4 13 8-13 8z"/>',"link":'<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
    "shield":'<path d="M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6z"/>',"refresh":'<path d="M20 11a8 8 0 0 0-14.6-4.5L3 9m0-5v5h5M4 13a8 8 0 0 0 14.6 4.5L21 15m0 5v-5h-5"/>'
  };
  icons.layers = icons["layers-3"]; icons["user-plus"]=icons["user-round-plus"];icons["layout-panel-left"]=icons["panel-left"];
  Object.assign(icons, {
    "mic":'<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>',
    "mic-off":'<path d="m3 3 18 18M15 9.3V6a3 3 0 0 0-5.7-1.3M9 9v2a3 3 0 0 0 5.1 2.1M19 11a7 7 0 0 1-1.1 3.8M5 11a7 7 0 0 0 11.3 5.5M12 18v3"/>',
    "video-off":'<path d="m3 3 18 18M10.5 6H14a2 2 0 0 1 2 2v3.5l5-3.5v8M16 16a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2"/>',
    "phone-off":'<path d="M10.7 13.3a14 14 0 0 1-2.4-3.2l1.6-1.6a1 1 0 0 0 .2-1.1L8.7 4.6A1 1 0 0 0 7.6 4H5a2 2 0 0 0-2 2.2A17 17 0 0 0 7.3 16.7M14 16.4l1.6-1.6a1 1 0 0 1 1.1-.2l2.8 1.4a1 1 0 0 1 .5 1V20a2 2 0 0 1-2.2 2 17 17 0 0 1-6.7-2.4M21 3 3 21"/>',
    "radio":'<circle cx="12" cy="12" r="2"/><path d="M8.5 8.5a5 5 0 0 0 0 7m7 0a5 5 0 0 0 0-7M5.6 5.6a9 9 0 0 0 0 12.8m12.8 0a9 9 0 0 0 0-12.8"/>',
    "captions":'<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M7 15h4m4 0h2M7 11h2m4 0h4"/>',
    "circle-dot":'<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.5" fill="currentColor"/>',
    "notebook-pen":'<path d="M13.4 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7.4M2 7h4m-4 5h4m-4 5h4M18.4 3.6a2 2 0 0 1 2.9 2.9L15 12.8l-3.6.9.9-3.6z"/>',
    "square":'<rect x="5" y="5" width="14" height="14" rx="2"/>',
    "pause":'<path d="M8 5v14M16 5v14"/>',
    "calendar-clock":'<path d="M21 10V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h6M3 10h18M8 2v4m8-4v4"/><circle cx="17" cy="17" r="4"/><path d="M17 15.5V17l1 1"/>',
    "volume-2":'<path d="M11 5 6 9H3v6h3l5 4zM16 9a5 5 0 0 1 0 6M19 7a8 8 0 0 1 0 10"/>',
    "key":'<circle cx="8" cy="15" r="4"/><path d="m11 12 9-9 3 3-2 2 2 2-2 2-2-2-3 3"/>'
  });
  function icon(name,size=16) {
    return `<svg aria-hidden="true" focusable="false" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">${icons[name] || icons.folder}</svg>`;
  }
  let toastTimer;
  function toast(message) {
    if (/余额不足|可用资源包|insufficient_quota/i.test(message)) message="La cuenta del proveedor agotó su saldo o cuota. Revisá la facturación o elegí otra conexión.";
    clearTimeout(toastTimer);$("toast").textContent=M?.lastSaveSucceeded===false?message+" · Cambios solo en esta sesión":message;
    toastTimer=setTimeout(()=>$("toast").textContent="",3700);
  }

  // Modo: offline (file:// o servir.mjs, demo en localStorage) o en vivo contra la API.
  let M = null;
  let boot = await Api.detect();
  // El cartel de login se arma antes de saber quién sos: sin el copy cargado muestra las claves crudas.
  await window.AgoraI18n?.load();
  if (boot.mode === "login") boot = await loginFlow();
  const live = boot.mode === "live";
  if (live) {
    M = Api.createLiveModel(boot.me, { onChange: onLiveChange, onConnection: renderPill, onError: toast });
    try { await M.init(); } catch (error) { toast(error.message || "No pudimos cargar el espacio."); }
    await window.AgoraI18n?.load(M.me?.locale);
  } else {
    M = window.AgoraModel;
    await window.AgoraI18n?.load();
  }
  let state = M.load();
  let viewingHome = true;
  let roomId = null;
  let tab = "chat", historyOpen = false;
  const drafts = new Map(), draftFiles = new Map(), jobs = new Map();
  let speakAloud = false;
  try { speakAloud = sessionStorage.getItem("agora.speak") === "1"; } catch {}
  let recognition = null;
  const current = () => M.getRoom(state, roomId) || state.rooms[0];
  const agentStatus = document.createElement("div");
  agentStatus.setAttribute("role", "status");
  let statusMarkup = "";
  const absenceLines = ["se fue a tomar un café…", "se fue a tomar aire, ya vuelve…"];
  const inferenceFailures = new Set(["llm_no_model", "llm_unavailable", "llm_auth", "llm_provider_quota", "llm_rate_limit", "llm_timeout", "llm_budget"]);

  function renderAgentStatus() {
    const byAgent = new Map();
    const priority = job => job.draft ? 3 : job.writing ? 2 : job.absence ? 0 : 1;
    for (const job of jobs.values()) {
      if (job.roomId !== roomId) continue;
      const prior = byAgent.get(job.agentId);
      if (!prior || priority(job) > priority(prior)) byAgent.set(job.agentId, job);
    }
    const en = M.me?.locale === "en";
    const lines = [...byAgent.values()].map(job => {
      const p = job.agentId ? M.people[job.agentId] : null;
      const name = p?.name || "";
      if (job.draft && !job.absence) {
        const role = p?.type === "agent" ? `<span class="role-badge">${icon("sparkles",10)}${esc(window.AgoraI18n?.text("agent.role." + (p.key || "")) || p.role)}</span>` : "";
        const label = job.provisional
          ? (en ? "Provisional reply · waiting for model…" : "Respuesta provisional · esperando modelo…")
          : (en ? "Writing…" : "Escribiendo…");
        return `<article class="msg is-provisional">${avatar(job.agentId,35)}<div class="msg-body"><div class="msg-head"><strong>${esc(name || "El agente")}</strong>${role}<span class="msg-status is-provisional">${esc(label)}</span></div><div class="msg-part"><p>${esc(job.draft)}</p></div></div></article>`;
      }
      const action = job.absence || agentProgressLabel(job, en);
      return `<div class="feedback-line"${job.absence ? ' title="Inferencia no disponible"' : ""}>${icon("sparkles",14)}${esc((name || "El agente") + " " + action)}</div>`;
    }).join("");
    if (statusMarkup !== lines) {
      statusMarkup = lines;
      agentStatus.innerHTML = lines;
    }
    agentStatus.hidden = !lines;
  }

  function agentProgressLabel(job, en) {
    if (job.activity && !en) return job.activity;
    if (job.writing) return en ? "is writing…" : "está escribiendo…";
    if (job.tool?.startsWith("github.read_") || job.tool === "github.list_tree") {
      return en ? "is reading the repository…" : "está leyendo el repositorio…";
    }
    if (job.tool?.startsWith("desk.")) {
      return en ? "is working on the workbench…" : "está trabajando en la mesa…";
    }
    if (job.tool === "ops.server_read" || job.phase === "Leyendo el servidor") {
      return en ? "is reading the server…" : "está consultando el servidor…";
    }
    if (job.tool) return en ? "is using a tool…" : "está usando una herramienta…";
    if (job.phase === "Leyendo el contexto de la sala") {
      return en ? "is reading the room context…" : "está leyendo el contexto de la sala…";
    }
    return en ? "is thinking…" : "está pensando…";
  }

  function trackAgentJob(key, room, agentId, absence, expires = false) {
    const job = { roomId: room, agentId, absence, writing: false, draft: "", provisional: false, phase: "", tool: "", activity: "" };
    jobs.set(key, job);
    if (!expires) return;
    setTimeout(() => {
      if (jobs.get(key) !== job) return;
      jobs.delete(key);
      if (roomId === room) renderAgentStatus();
    }, 45_000);
  }

  function loginFlow() {
    return new Promise(resolve => {
      window.AgoraDialogs.open("login", { icon, toast, room: { name: "" }, async onLogin(email, password) {
        await Api.login(email, password);
        const next = await Api.detect();
        if (next.mode !== "live") throw new Error("No pudimos abrir la sesión. Probá de nuevo.");
        $("dialog").close();
        resolve(next);
      } });
    });
  }
  function glyph(key) {
    if(key==="clara") return '<svg viewBox="0 0 32 32" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.4">'+Array.from({length:8},(_,i)=>`<path d="M16 3c3.7 2.8 3.3 8.4 0 13-3.3-4.6-3.7-10.2 0-13z" transform="rotate(${45*i} 16 16)"/>`).join("")+'</svg>';
    if(key==="nico") return '<svg viewBox="0 0 32 32" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2"><ellipse cx="16" cy="16" rx="13" ry="5.3" transform="rotate(-48 16 16)"/><ellipse cx="16" cy="16" rx="13" ry="5.3" transform="rotate(12 16 16)"/><ellipse cx="16" cy="16" rx="13" ry="5.3" transform="rotate(72 16 16)"/></svg>';
    return icon("sparkles",18);
  }
  function avatar(id,size=34) {
    const p=M.people[id]||M.people[M.currentUser]||{name:"",type:"human",initials:"?",color:"#e0e5ff"},key=p.key??p.id;
    const inner=key==="seba"?'<img src="assets/seba.webp" alt="">':p.type==="agent"?glyph(key):esc(p.initials);
    return `<span class="avatar" title="${esc(p.name)}" style="width:${size}px;height:${size}px;--av-color:${esc(p.color)};--av-ink:var(--ink-${esc(key)},var(--ink));font-size:${Math.round(size*.38)}px">${inner}</span>`;
  }
  function poster(art) {
    const color=/^#[a-f\d]{6}$/i.test(art.color)?art.color:M.palette.azul;
    const channel=[1,3,5].map(n=>parseInt(color.slice(n,n+2),16)/255).map(x=>x<=.04045?x/12.92:((x+.055)/1.055)**2.4);
    const ink=(channel[0]*.2126+channel[1]*.7152+channel[2]*.0722)>.37?"var(--art-dark)":"var(--art-light)";
    if(art.type!=="poster")return `<article class="document-art" style="--poster-accent:${color}">${icon("file-text",21)}<h3>${esc(art.headline)}</h3><p>${esc(art.subtitle)}</p><ul>${(art.points||[]).map(p=>`<li>${esc(p)}</li>`).join("")}</ul></article>`;
    const star=Array.from({length:32},(_,i)=>{const r=i%2?5.8:12,a=i*Math.PI/16;return (12+r*Math.cos(a)).toFixed(1)+","+(12+r*Math.sin(a)).toFixed(1);}).join(" ");
    return `<div class="poster" style="--poster-accent:${color};--poster-on:${ink}" role="img" aria-label="${esc(art.headline)}. ${esc(art.subtitle)} Silla escultórica de acero cromado."><img class="poster-photo" src="assets/forma-chair.webp" alt=""><div class="poster-top"><span>ESTUDIO DE DISEÑO</span><span>COLECCIÓN N° 01</span></div><div class="poster-word${art.headline==="forma."?"":" custom"}">${esc(art.headline)}</div><svg class="print-star" viewBox="0 0 24 24" aria-hidden="true"><polygon points="${star}" fill="currentColor"/></svg><div class="poster-bottom"><span>${esc(art.subtitle)}</span><span class="barcode" aria-hidden="true"></span></div></div>`;
  }
  function dialog(mode,room=current()) {
    closePopovers();window.AgoraDialogs.open(mode,{M,state,room,live,onRoom:openRoom,onChange:render,toast,icon,avatar,poster,onLogout:logout});
  }
  async function logout() {
    try{await M.logout();}catch{}
    try{sessionStorage.removeItem("agora.openRoom");}catch{}
    location.reload();
  }
  function renderPill(status=M.connection) {
    const pill=$("mode-pill");
    if(!live){pill.innerHTML=`<span class="demo-dot"></span>${esc(t("conn.demo"))}`;pill.setAttribute("aria-label",t("conn.demoDetail"));return;}
    const labels={live:t("conn.live"),connecting:t("conn.connecting"),reconnecting:t("conn.reconnecting"),closed:t("conn.closed")};
    const label=labels[status]||t("conn.live");
    pill.innerHTML=`<span class="demo-dot ${status==="live"?"":"is-"+esc(status)}"></span>${esc(label)}`;
    pill.setAttribute("aria-label",t("conn.status",{state:label}));
  }
  function roomUseKey() {
    return "agora.roomUses." + (M.currentUser || M.me?.id || "local");
  }
  function roomUses() {
    try { return JSON.parse(localStorage.getItem(roomUseKey()) || "{}"); } catch { return {}; }
  }
  function noteRoomUse(id) {
    const uses = roomUses();
    uses[id] = (Number(uses[id]) || 0) + 1;
    try { localStorage.setItem(roomUseKey(), JSON.stringify(uses)); } catch {}
  }
  function roomsOf(type) {
    const uses = roomUses();
    const score = (room) => (Number(room.useCount) || 0) + (Number(uses[room.id]) || 0);
    return state.rooms.filter(r => r.kind === type).sort((a, b) => score(b) - score(a));
  }
  function renderNav() {
    $("room-nav").innerHTML=[["department","nav.departments","nav.createDepartment"],["project","nav.projects","nav.createProject"]].map(([type,title,create])=>`<div class="nav-group"><div class="nav-label"><span class="nav-label-text">${t(title)}</span><button data-act="create-${type}" aria-label="${esc(t(create))}">${icon("plus",14)}</button></div>${roomsOf(type).map(r=>{const here=!viewingHome&&r.id===roomId;return `<button class="room-link${here?" current":""}" data-act="room" data-id="${esc(r.id)}"${here?' aria-current="page"':""}><span>${icon(r.kind==="project"?"hash":r.icon)}</span><span class="rail-label">${esc(r.name)}</span></button>`;}).join("")}</div>`).join("");
  }
  function renderHeader() {
    const r=current(),kind=r.kind==="project"?"Proyecto":"Departamento";
    applyRoomLook(r);
    $("room-title").textContent=r.name;$("room-title").title=r.description || r.name;
    document.title=r.name+" — Ágora";
    $("team-stack").innerHTML=r.members.slice(0,3).map(id=>avatar(id,32)).join("")+(r.members.length>3?`<span class="avatar" style="width:32px;height:32px"><span class="more-count">+${r.members.length-3}</span></span>`:"");
  }
  function pieceLink(version) {
    if(!version)return "";
    return `<button class="piece-link" data-act="piece" data-id="${esc(version.id)}"><span class="file-icon">${icon(version.artifact.type==="poster"?"image":"file-text",19)}</span><span class="file-info"><strong>${esc(version.artifact.name)}</strong><small>${esc(version.label)} · ${version.artifact.type==="poster"?"Diseño gráfico":"Documento"}</small></span><span class="end">${icon("arrow-up-right",14)}</span></button>`;
  }
  const kb=size=>Math.max(1,Math.round((Number(size)||0)/1024))+" KB";
  function fileRow(message) {
    const f=message.attachment;
    return `<button class="file-row" data-act="open-file" data-id="${esc(message.id)}"><span class="file-icon">${icon(f.type.startsWith("image/")?"image":"paperclip",17)}</span><span class="file-info"><strong>${esc(f.name)}</strong><small>${kb(f.size)} · ${esc(M.people[message.author].name)}</small></span><span class="end">${icon("arrow-up-right",14)}</span></button>`;
  }
  function driveRow(file) {
    return `<button class="file-row" data-act="open-drive" data-id="${esc(file.id)}"><span class="file-icon">${icon(file.mime.startsWith("image/")?"image":"paperclip",17)}</span><span class="file-info"><strong>${esc(file.name)}</strong><small>${kb(file.size)} · ${esc(M.people[file.uploadedBy.id].name)}${file.folder?" · "+esc(file.folder):""}</small></span><span class="end">${icon("arrow-up-right",14)}</span></button>`;
  }
  function blockSpanEnd(text, start) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (esc) { esc = false; continue; }
      if (ch === "\\") { esc = true; continue; }
      if (ch === '"') { inStr = !inStr; continue; }
      if (inStr) continue;
      if (ch === "{") depth++;
      else if (ch === "}") { depth--; if (depth === 0) return i; }
    }
    return -1;
  }
  function messageBlocks(raw) {
    const re = /⟦(credencial|card|suggestions|secret)⟧/g;
    const spans = [];
    let m;
    while ((m = re.exec(raw)) !== null) {
      const start = m.index;
      const after = raw.slice(start + m[0].length);
      let end = start + m[0].length;
      const brace = after.indexOf("{");
      if (brace !== -1) {
        const bEnd = blockSpanEnd(after, brace);
        if (bEnd !== -1) end = start + m[0].length + brace + (bEnd - brace + 1);
      }
      spans.push({ start, end, type: m[1] });
    }
    let clean = raw;
    for (let i = spans.length - 1; i >= 0; i--) clean = clean.slice(0, spans[i].start) + clean.slice(spans[i].end);
    const blocks = spans.map(span => {
      const payload = raw.slice(span.start + "⟦" + span.type + "⟧".length, span.end);
      let json = null;
      if (payload.trim().startsWith("{")) { try { json = JSON.parse(payload); } catch {} }
      return { type: span.type, json };
    });
    return { text: clean.trim(), blocks };
  }
  function credentialHtml(meta) {
    const credBrowse = esc(meta.browseUrl || (meta.provider === "gemini" ? "https://aistudio.google.com/apikey" : "https://chatgpt.com/"));
    return `<form class="credential-card" autocomplete="off" data-browse="${credBrowse}"><p>La clave se guarda en la bóveda de la empresa. No queda en el chat y el agente no la ve.</p><label>Proveedor<select name="kind"><option value="openai"${meta.provider==="openai"?" selected":""}>OpenAI / Codex</option><option value="gemini"${meta.provider==="gemini"?" selected":""}>Gemini</option></select></label><label>Nombre<input name="name" value="${esc(meta.provider === "gemini" ? "Gemini" : "OpenAI")}" maxlength="80"></label><label>Clave o token<input name="key" type="password" autocomplete="off" spellcheck="false"></label><div class="credential-actions"><button type="button" class="muted-btn" data-act="credential-browse">Abrir el navegador</button><button type="button" class="muted-btn" data-act="credential-save">Guardar</button></div><small class="credential-note">Abrí el sitio del proveedor, iniciá sesión y copiá el token al campo. La clave no vuelve sola al chat.</small></form>`;
  }
  function cardHtml(json) {
    let html = `<div class="ui-block ui-card">`;
    if (json && json.title) html += `<h4>${esc(json.title)}</h4>`;
    if (json && json.text) html += `<p>${esc(json.text)}</p>`;
    if (json && Array.isArray(json.buttons) && json.buttons.length) {
      html += `<div class="ui-block-buttons">`;
      for (const b of json.buttons) {
        if (b.kind === "link" && b.url) html += `<button type="button" class="muted-btn" data-act="ui-link" data-url="${esc(b.url)}">${esc(b.label)}</button>`;
        else html += `<button type="button" class="muted-btn" data-act="ui-action" data-id="${esc(b.id)}" data-label="${esc(b.label)}">${esc(b.label)}</button>`;
      }
      html += `</div>`;
    }
    html += `</div>`;
    return html;
  }
  function suggestionsHtml(json) {
    const options = json && Array.isArray(json.options) ? json.options : [];
    return `<div class="ui-block ui-suggestions">${options.map(o => `<button type="button" class="suggestion-chip" data-act="ui-suggestion" data-text="${esc(o)}">${esc(o)}</button>`).join("")}</div>`;
  }
  function secretHtml(json) {
    const name = json && json.name ? json.name : "";
    let html = `<form class="ui-block ui-secret" autocomplete="off">`;
    if (json && json.label) html += `<p>${esc(json.label)}</p>`;
    if (json && json.hint) html += `<small class="credential-note">${esc(json.hint)}</small>`;
    html += `<label>Valor<input name="value" type="text" placeholder="Valor del secreto ${esc(name)}"></label><div class="credential-actions"><button type="button" class="muted-btn" data-act="secret-save" data-name="${esc(name)}">Guardar</button></div></form>`;
    return html;
  }
  function renderBlockHtml(block) {
    if (block.type === "credential") return credentialHtml(block.json || {});
    if (block.type === "card") return cardHtml(block.json || {});
    if (block.type === "suggestions") return suggestionsHtml(block.json || {});
    if (block.type === "secret") return secretHtml(block.json || {});
    return "";
  }
  function renderChat(scroll=false) {
    const r=current(), board=$("messages"), previous=board.scrollTop;
    $("composer-region").hidden=tab==="files";
    $("tab-chat").classList.toggle("active",tab==="chat");$("tab-files").classList.toggle("active",tab==="files");
    $("tab-work").classList.toggle("active",tab==="work");$("app").classList.toggle("mobile-work-open",tab==="work");
    for(const [id,name] of [["tab-chat","chat"],["tab-files","files"],["tab-work","work"]])$(id).setAttribute("aria-pressed",String(name===tab));
    if(live&&!r.loaded){
      board.innerHTML=r.openError
        ? `<div class="empty-area"><h3>No pudimos abrir la sala</h3><p>${esc(r.openError)}</p><button type="button" class="muted-btn" data-act="retry-room">Reintentar</button></div>`
        : '<p class="empty-area" role="status">Abriendo la sala…</p>';
      return;
    }
    if(tab==="files"){
      const shared=live
        ? (r.drive.files.slice(0,30).map(driveRow).join("")+(r.drive.files.length?`<button class="muted-btn files-more" data-act="surface" data-panel="drive">${icon("hard-drive",13)}Abrir el Drive de la sala</button>`:""))
        : r.messages.filter(m=>m.attachment).map(fileRow).join("");
      board.innerHTML=`<h3 class="files-header">Pieza de la sala</h3>${pieceLink(r.versions[0])||'<p class="empty-area">Todavía no hay una pieza en la mesa.</p>'}<h3 class="files-header attachment-title">Archivos compartidos</h3>${shared||'<p class="empty-area">Los archivos que adjuntes al chat aparecerán acá.</p>'}`;
    }else{
      let lastDate="";
      const groups = [];
      for (const message of r.messages) {
        const previous = groups.at(-1)?.at(-1);
        if (previous?.author === message.author && M.people[message.author].type === "agent" &&
            new Date(previous.createdAt).toDateString() === new Date(message.createdAt).toDateString()) {
          groups.at(-1).push(message);
        } else {
          groups.push([message]);
        }
      }
      board.innerHTML=groups.map(([m, ...rest])=>{
        const p=M.people[m.author],d=new Date(m.createdAt),today=new Date();
        const date=d.toLocaleDateString("es-AR",{day:"numeric",month:"long"}),separator=date!==lastDate?`<div class="day">${d.toDateString()===today.toDateString()?"Hoy":esc(date)}</div>`:"";lastDate=date;
        const role=p.type==="agent"?`<span class="role-badge">${icon("sparkles",10)}${esc(window.AgoraI18n?.text("agent.role." + (p.key || "")) || p.role)}</span>`:m.author===M.currentUser?`<span class="you-badge">${esc(t("you"))}</span>`:"";
        const status=m.failed?'<span class="msg-status is-failed">No se envió</span>':m.pending?'<span class="msg-status">Enviando…</span>':"";
        const shownVersions = new Set();
        const shownText = new Set();
        const content = [m, ...rest].filter(item => {
          const key = String(item.text || "").trim();
          if (!key || item.attachment || item.versionId) return true;
          if (shownText.has(key)) return false;
          shownText.add(key);
          return true;
        }).map(item => {
          const raw = String(item.text || "");
          const blockInfo = messageBlocks(raw);
          const visible = blockInfo.text.trim();
          const text = visible ? `<p>${esc(visible)}</p>${p.type === "agent" ? `<button type="button" class="msg-speak" data-act="speak" data-id="${esc(item.id)}" aria-label="Leer en voz alta">${icon("volume-2", 13)}</button>` : ""}` : "";
          const blocksHtml = blockInfo.blocks.map(renderBlockHtml).join("");
          const attachment = item.attachment ? fileRow(item) : "";
          const piece = item.versionId && !shownVersions.has(item.versionId) ? (shownVersions.add(item.versionId), pieceLink(r.versions.find(v => v.id === item.versionId))) : "";
          return `<div class="msg-part" data-id="${esc(item.id)}">${text}${blocksHtml}${attachment}${piece}</div>`;
        }).join("");
        return `${separator}<article class="msg${m.pending?" is-pending":""}">${avatar(m.author,35)}<div class="msg-body"><div class="msg-head"><strong>${esc(p.name)}</strong>${role}${m.inferenceModel?`<span class="role-badge">${esc(m.inferenceModel)}</span>`:""}<time>${esc(m.time)}</time>${status}</div>${content}</div></article>`;
      }).join("") || `<div class="empty-area"><h3>${esc(t("chat.emptyTitle"))}</h3><p>${esc(t("chat.emptyBody"))}</p></div>`;
      renderAgentStatus();
      board.append(agentStatus);
    }
    board.scrollTop=scroll?board.scrollHeight:previous;
    $("send").disabled=!$("input").value.trim()&&!draftFiles.get(roomId);
    fitComposer();
  }
  const TASK_STATE = {
    bloqueado: ["desk.blocked", "is-blocked", "!"],
    "en curso": ["desk.doing", "is-active", "◐"],
    "en revision": ["desk.review", "is-review", "◉"],
    pendiente: ["desk.todo", "is-open", "○"],
    listo: ["desk.done", "is-done", "✓"]
  };
  const TASK_ORDER = ["en curso", "en revision", "bloqueado", "pendiente", "listo"];
  let openTaskId = null;
  let editingProposalId = null, proposalDraft = null;
  function statusName(status) {
    const state = TASK_STATE[status] || TASK_STATE.pendiente;
    const label = t(state[0]);
    const fallback = { bloqueado: "Bloqueado", "en curso": "En curso", "en revision": "En revisión", pendiente: "Por hacer", listo: "Listo" };
    return label && label !== state[0] ? label : fallback[status] || "Por hacer";
  }
  function roomPeople(room) {
    return (room.members || []).map((id) => M.people[id]).filter(Boolean);
  }
  function taskEditor(task, room) {
    if (openTaskId !== task.id) return "";
    const people = roomPeople(room);
    const ownerValue = task.owner ? `${task.owner.type}:${task.owner.id}` : "";
    return `<form class="task-editor">
      <label>Título<input name="title" value="${esc(task.title)}" maxlength="220"></label>
      <label>Estado<select name="status">${TASK_ORDER.map((status) => `<option value="${status}"${status === task.status ? " selected" : ""}>${esc(statusName(status))}</option>`).join("")}</select></label>
      <label>Detalle<textarea name="details" rows="4" maxlength="8000" placeholder="Specs, contenido, notas">${esc(task.details || "")}</textarea></label>
      <label>Responsable<select name="owner"><option value="">Sin responsable</option>${people.map((person) => {
        const value = `${person.type || "human"}:${person.id}`;
        return `<option value="${esc(value)}"${value === ownerValue ? " selected" : ""}>${esc(person.name)}</option>`;
      }).join("")}</select></label>
      <button type="button" class="muted-btn" data-act="task-save" data-id="${esc(task.id)}">Guardar</button>
    </form>`;
  }
  const projectDisclosureStates = new Map();
  function projectDisclosureKey(id) {
    return `agora.project-expanded.${M.me?.id ?? "local"}.${id}`;
  }
  function projectOpen(id, active) {
    const key = projectDisclosureKey(id);
    if (projectDisclosureStates.has(key)) return projectDisclosureStates.get(key);
    try {
      const saved = localStorage.getItem(key);
      if (saved !== null) return saved === "1";
    } catch {}
    return active;
  }
  document.addEventListener("toggle", (event) => {
    const card = event.target;
    if (!card.isConnected || !card.matches?.("details[data-project-card]")) return;
    const key = projectDisclosureKey(card.dataset.projectCard);
    projectDisclosureStates.set(key, card.open);
    try { localStorage.setItem(key, card.open ? "1" : "0"); } catch {}
  }, true);
  function projectCardHeader(project, count, active) {
    return `<summary class="project-card-toggle">
      <span class="project-card-chevron" aria-hidden="true">${icon("chevron-right", 16)}</span>
      <span class="project-card-heading"><strong>${esc(project.title)}</strong><span class="project-card-meta">${active ? `<span>${esc(t("desk.active"))}</span>` : ""}${projectLead(project.coordinator)}</span></span>
      <span class="plan-count">${esc(count)}</span>
    </summary>`;
  }
  const PLAN_CHANGE_LABEL = { create: "Crear tarea", close: "Cerrar tarea", reassign: "Reasignar", replan: "Replanificar", reorder: "Reordenar" };
  const PLAN_REPLAN_STATUSES = ["pendiente", "en curso", "en revision", "bloqueado"];
  function planDate(iso) {
    if (!iso) return "";
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? "" : date.toLocaleString("es-AR", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  }
  function proposalEntry(change) {
    return {
      ...change,
      include: true,
      draft: {
        title: change.title || "",
        owner: change.owner ? `${change.owner.type}:${change.owner.id}` : "",
        status: change.status || "pendiente",
        note: change.note || "",
        reason: change.reason || ""
      }
    };
  }
  function startProposalDraft(proposal) {
    editingProposalId = proposal.id;
    proposalDraft = { id: proposal.id, changes: (proposal.changes || []).map(proposalEntry) };
  }
  function ownerFromValue(value) {
    const [type, id] = String(value || "").split(":");
    if (!id || (type !== "human" && type !== "agent")) return null;
    return { type, id };
  }
  function ownerNameFromValue(value) {
    const ref = ownerFromValue(value);
    if (!ref) return "Sin responsable";
    return M.people?.[ref.id]?.name || "Responsable";
  }
  function updateProposalDraftField(input) {
    if (!proposalDraft) return;
    const index = Number(input.dataset.changeIndex);
    const entry = proposalDraft.changes[index];
    if (!entry) return;
    if (input.dataset.changeInclude !== undefined) { entry.include = !!input.checked; return; }
    const field = input.dataset.changeField;
    if (!field) return;
    entry.draft[field] = input.value;
  }
  function keepProposalDraft() {
    const card = document.querySelector(".plan-proposal.is-editing");
    if (!card || !proposalDraft) return;
    card.querySelectorAll("[data-change-include]").forEach((input) => updateProposalDraftField(input));
    card.querySelectorAll("[data-change-field]").forEach((input) => updateProposalDraftField(input));
  }
  function proposalDraftChanges(proposal) {
    const entries = proposalDraft && proposalDraft.id === proposal.id
      ? proposalDraft.changes
      : (proposal.changes || []).map(proposalEntry);
    const changes = [];
    for (const entry of entries) {
      if (!entry.include) continue;
      const reason = String(entry.draft.reason || "").trim();
      if (entry.kind === "create") {
        const title = String(entry.draft.title || "").trim();
        if (title.length < 3) continue;
        const owner = ownerFromValue(entry.draft.owner);
        changes.push({ kind: "create", title, ...(owner ? { owner } : {}), status: entry.draft.status === "en curso" ? "en curso" : "pendiente", reason });
        continue;
      }
      if (entry.kind === "reassign") {
        changes.push({ kind: "reassign", taskId: entry.taskId, owner: ownerFromValue(entry.draft.owner), reason });
        continue;
      }
      if (entry.kind === "replan") {
        const note = String(entry.draft.note || "").trim();
        changes.push({ kind: "replan", taskId: entry.taskId, status: entry.draft.status || "pendiente", ...(note ? { note } : {}), reason });
        continue;
      }
      if (entry.kind === "close") {
        changes.push({ kind: "close", taskId: entry.taskId, reason });
        continue;
      }
      if (entry.kind === "reorder") {
        changes.push({ kind: "reorder", taskIds: entry.taskIds, reason });
      }
    }
    return changes;
  }
  function planProgressHtml(desk) {
    const progress = desk.progress || {};
    const total = Number(progress.total) || 0;
    const done = Number(progress.done) || 0;
    const percent = Math.max(0, Math.min(100, Number(progress.percent) || (total ? Math.round((done / total) * 100) : 0)));
    const parts = [`${done} de ${total} listas (${percent}%)`];
    if (progress.blocked) parts.push(`${progress.blocked} bloqueada${progress.blocked === 1 ? "" : "s"}`);
    if (progress.inProgress) parts.push(`${progress.inProgress} en curso`);
    if (progress.planChanges) parts.push(`${progress.planChanges} cambios de plan aplicados`);
    return `<div class="plan-progress" aria-label="Avance del plan"><div class="plan-meter" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}"><span style="width:${percent}%"></span></div><p class="plan-meter-label">${esc(parts.join(" · "))}</p></div>`;
  }
  function planChangesHtml(proposal, desk, room, editing) {
    const tasks = new Map((desk.tasks || []).map((task) => [task.id, task.title]));
    const entries = proposalDraft && proposalDraft.id === proposal.id ? proposalDraft.changes : (proposal.changes || []).map(proposalEntry);
    const taskTitle = (taskId) => tasks.get(taskId) || "Tarea del plan";
    return entries.map((entry, index) => {
      const draft = entry.draft;
      const kindLabel = PLAN_CHANGE_LABEL[entry.kind] || entry.kind;
      if (editing) {
        const people = roomPeople(room);
        const ownerOptions = [`<option value="">Sin responsable</option>`, ...people.map((person) => {
          const value = `${person.type || "human"}:${person.id}`;
          return `<option value="${esc(value)}"${value === draft.owner ? " selected" : ""}>${esc(person.name)}</option>`;
        })].join("");
        const statuses = entry.kind === "create" ? ["pendiente", "en curso"] : PLAN_REPLAN_STATUSES;
        const statusOptions = statuses.map((status) => `<option value="${esc(status)}"${status === draft.status ? " selected" : ""}>${esc(statusName(status))}</option>`).join("");
        const titleInput = `<label>Título<input type="text" data-change-index="${index}" data-change-field="title" value="${esc(draft.title)}" maxlength="220"></label>`;
        const ownerInput = `<label>Responsable<select data-change-index="${index}" data-change-field="owner">${ownerOptions}</select></label>`;
        const statusInput = `<label>Estado<select data-change-index="${index}" data-change-field="status">${statusOptions}</select></label>`;
        const noteInput = `<label>Nota<textarea data-change-index="${index}" data-change-field="note" rows="2" maxlength="600">${esc(draft.note)}</textarea></label>`;
        const reasonInput = `<label>Motivo<input type="text" data-change-index="${index}" data-change-field="reason" value="${esc(draft.reason)}" maxlength="400"></label>`;
        let fields = reasonInput;
        if (entry.kind === "create") fields = titleInput + ownerInput + statusInput + reasonInput;
        else if (entry.kind === "reassign") fields = ownerInput + reasonInput;
        else if (entry.kind === "replan") fields = statusInput + noteInput + reasonInput;
        const target = entry.kind === "reorder"
          ? (entry.taskIds || []).map(taskTitle).join(" → ")
          : entry.kind === "create" ? "" : taskTitle(entry.taskId);
        return `<li class="plan-change is-editing${entry.include ? "" : " is-excluded"}"><label class="plan-change-toggle"><input type="checkbox" data-change-include="${index}" data-change-index="${index}"${entry.include ? " checked" : ""}>Incluir</label><div class="plan-change-body"><span class="plan-change-kind">${esc(kindLabel)}</span>${target ? `<strong>${esc(target)}</strong>` : ""}<small class="plan-change-evidence">Evidencia: ${esc(entry.evidence || "sin evidencia")}</small><div class="plan-change-fields">${fields}</div></div></li>`;
      }
      const detail = entry.kind === "create"
        ? (draft.title || entry.title || "")
        : entry.kind === "reorder"
          ? (entry.taskIds || []).map(taskTitle).join(" → ")
          : taskTitle(entry.taskId);
      const meta = [];
      if (entry.kind === "create" || entry.kind === "reassign") meta.push(ownerNameFromValue(draft.owner));
      if (entry.kind === "create" || entry.kind === "replan") meta.push(statusName(draft.status));
      if (entry.kind === "replan" && draft.note) meta.push(`Nota: ${draft.note}`);
      return `<li class="plan-change${entry.include ? "" : " is-excluded"}"><span class="plan-change-kind">${esc(kindLabel)}</span><div class="plan-change-body"><strong>${esc(detail)}</strong>${meta.length ? `<span class="plan-change-meta">${esc(meta.join(" · "))}</span>` : ""}<p>${esc(draft.reason || entry.reason || "")}</p><small class="plan-change-evidence">Evidencia: ${esc(entry.evidence || "sin evidencia")}</small></div>${entry.include ? "" : `<span class="plan-change-off">No se aplica</span>`}</li>`;
    }).join("");
  }
  function planProposalHtml(desk, room) {
    const proposal = desk.pendingProposal;
    if (!proposal) return "";
    const editing = editingProposalId === proposal.id;
    const generator = proposal.generator === "model" ? "modelo" : proposal.generator === "manual" ? "agente" : "pulso";
    const when = planDate(proposal.createdAt);
    const who = proposal.generatedBy?.name || "Alguien";
    const actions = editing
      ? `<div class="plan-proposal-actions"><button type="button" class="muted-btn" data-act="proposal-save">${icon("check", 12)}Guardar cambios</button><button type="button" class="muted-btn" data-act="proposal-accept" data-id="${esc(proposal.id)}">${icon("check", 12)}Aceptar cambios</button><button type="button" class="muted-btn" data-act="proposal-cancel">Cancelar</button></div>`
      : `<div class="plan-proposal-actions"><button type="button" class="muted-btn" data-act="proposal-edit" data-id="${esc(proposal.id)}">${icon("pencil", 12)}Editar</button><button type="button" class="muted-btn" data-act="proposal-accept" data-id="${esc(proposal.id)}">${icon("check", 12)}Aceptar</button><button type="button" class="muted-btn" data-act="proposal-discard" data-id="${esc(proposal.id)}">Descartar</button></div>`;
    return `<section class="plan-proposal${editing ? " is-editing" : ""}" data-proposal-id="${esc(proposal.id)}" aria-label="Propuesta de rediseño de plan">
      <header class="plan-proposal-head"><span class="plan-proposal-badge">${icon("sparkles", 12)}Propuesta de plan</span><span class="plan-proposal-meta">${esc(who)} · ${esc(when)} · ${esc(generator)}</span></header>
      <h4>${esc(proposal.summary)}</h4>
      <p class="plan-proposal-reasoning">${esc(proposal.reasoning || "")}</p>
      <ul class="plan-proposal-changes">${planChangesHtml(proposal, desk, room, editing)}</ul>
      ${actions}
      ${editing ? `<p class="plan-proposal-hint">Desmarcá lo que no querés aplicar. Aceptar aplica sólo los cambios marcados.</p>` : ""}
    </section>`;
  }
  function planHistoryHtml(desk) {
    const decided = (desk.planProposals || []).filter((item) => item && item.status !== "pending");
    if (!decided.length) return "";
    const rows = decided.map((item) => {
      const when = planDate(item.decidedAt || item.createdAt);
      const status = item.status === "accepted" ? "Aceptada" : "Descartada";
      return `<li class="plan-history-row"><strong>${esc(status)}</strong><span>${esc(item.summary)}</span><small>${esc(item.decidedBy?.name || item.generatedBy?.name || "")} · ${esc(when)}${item.decisionNote ? ` · ${esc(item.decisionNote)}` : ""}</small></li>`;
    }).join("");
    return `<details class="plan-history"><summary>Propuestas decididas (${decided.length})</summary><ul>${rows}</ul></details>`;
  }
  function projectSummary(room) {
    const minutes = window.AgoraWorkspace.extractMinutes(room.messages || []);
    const desk = room.extra && room.extra.desk && room.extra.desk.project ? room.extra.desk : null;
    const decisions = minutes.decisions;
    const list = (label, items) => `<section><h3>${esc(label)}</h3>${items.length ? "<ul>" + items.map((item) => `<li>${esc(item.text)}</li>`).join("") + "</ul>" : `<p>${esc(t("desk.none"))}</p>`}</section>`;
    if (!desk) {
      const title = minutes.title;
      return `<section class="artifact-card project-summary is-working"><div class="project-summary-content">${title ? `<h3 class="plan-title">${esc(title)}</h3>` : ""}<p>${esc(t("desk.noTasksYet"))}</p>${list(t("desk.decisions"), decisions)}</div></section>`;
    }
    const tasks = [...desk.tasks].sort((a, b) => TASK_ORDER.indexOf(a.status) - TASK_ORDER.indexOf(b.status));
    const done = tasks.filter((item) => item.status === "listo").length;
    const count = tasks.length ? t("desk.of", { done, total: tasks.length }) : t("desk.noTasks");
    const rows = tasks.map((task) => {
      const state = TASK_STATE[task.status] || TASK_STATE.pendiente;
      const complete = task.status === "listo";
      return `<li class="linear-task ${state[1]}${openTaskId === task.id ? " is-open-editor" : ""}">
        <button type="button" class="task-check" data-act="task-check" data-id="${esc(task.id)}" aria-pressed="${complete}" aria-label="${complete ? "Marcar por hacer" : "Marcar lista"}">${complete ? "✓" : ""}</button>
        <button type="button" class="task-open" data-act="task-open" data-id="${esc(task.id)}"><span class="task-label">${esc(task.title)}</span><small class="task-status">${esc(statusName(task.status))}</small></button>
        <button type="button" class="task-owner-btn" data-act="task-open" data-id="${esc(task.id)}">${esc(task.owner ? task.owner.name : "Sin responsable")}</button>
        ${taskEditor(task, room)}
      </li>`;
    }).join("");
    return `<details class="artifact-card project-summary is-working project-disclosure" data-project-card="${esc(desk.project.id)}"${projectOpen(desk.project.id, true) ? " open" : ""}>
      ${projectCardHeader(desk.project, count, true)}
      <div class="project-summary-content">
        <div class="project-title-row"><input class="project-title-input" data-act="project-title" data-id="${esc(desk.project.id)}" value="${esc(desk.project.title)}" maxlength="120" aria-label="Título del proyecto">${tasks.length ? `<button type="button" class="muted-btn" data-act="plan-analyze" data-id="${esc(desk.project.id)}">${icon("sparkles", 12)}Analizar plan</button>` : ""}<button type="button" class="muted-btn" data-act="archive-project" data-id="${esc(desk.project.id)}" data-title="${esc(desk.project.title)}">Archivar</button></div>${planProgressHtml(desk)}${planProposalHtml(desk, room)}${planHistoryHtml(desk)}
        ${tasks.length ? `<ul class="task-list linear-tasks">${rows}</ul>` : `<p>${esc(t("desk.noTasksYet"))}</p>`}
        <form class="task-add"><input data-act="task-add-input" placeholder="Nueva tarea" maxlength="220" aria-label="Nueva tarea"><button type="button" class="muted-btn" data-act="task-add" data-id="${esc(desk.project.id)}">Agregar</button></form>
        ${list(t("desk.decisions"), decisions)}
        ${room.artifact ? `<section><h3>${esc(t("desk.deliverable"))}</h3><p>${esc(room.artifact.name)}</p></section>` : ""}
      </div>
    </details>`;
  }
  let piecePrompt = "", pieceCaret = 0;
  function fieldLabel(key) {
    const named = window.AgoraI18n?.text("desk.field." + key);
    if (named) return named;
    return key.replace(/[_-]/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, (s) => s.toUpperCase());
  }
  const pieceTitle = art => art?.name || art?.headline || art?.title || t("desk.piece");
  function pieceFields(art) {
    const fields = [];
    for (const [key, value] of Object.entries(art || {})) {
      if (key === "type") continue;
      if (typeof value === "string") fields.push({ key, kind: value.length > 160 || key === "summaryMarkdown" || key === "subtitle" ? "area" : "text", value });
      else if (Array.isArray(value) && value.every((item) => typeof item === "string")) fields.push({ key, kind: "lines", value: value.join("\n") });
    }
    return fields;
  }
  function renderPieceMarkdown(source) {
    const inline = (raw) => esc(raw).replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>').replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    const lines = String(source || "").replace(/\r\n/g, "\n").split("\n");
    const out = [];
    let list = "";
    const close = () => { if (list) { out.push(`</${list}>`); list = ""; } };
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) { close(); continue; }
      const heading = /^(#{1,4})\s+(.+)$/.exec(trimmed);
      if (heading) {
        close();
        const level = Math.min(heading[1].length + 1, 4);
        out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
        continue;
      }
      const bullet = /^[-*•]\s+(.+)$/.exec(trimmed);
      const numbered = /^\d+[.)]\s+(.+)$/.exec(trimmed);
      if (bullet || numbered) {
        const kind = bullet ? "ul" : "ol";
        if (list !== kind) { close(); out.push(`<${kind}>`); list = kind; }
        out.push(`<li>${inline((bullet || numbered)[1])}</li>`);
        continue;
      }
      close();
      out.push(`<p>${inline(trimmed)}</p>`);
    }
    close();
    return out.length ? `<div class="piece-md">${out.join("")}</div>` : "";
  }
  const FACTORY_ORDER = ["spec", "adr", "code_change", "test_report", "security_report", "runbook", "incident_postmortem", "automation_flow"];
  const FACTORY_NAME = { spec: "Spec", adr: "ADR", code_change: "Cambio", test_report: "Pruebas", security_report: "Seguridad", runbook: "Runbook", incident_postmortem: "Incidente", automation_flow: "Flujo" };
  const factoryFocus = new Map();
  function factoryPieces(room) {
    return FACTORY_ORDER.flatMap((type) => (room.pieces || []).filter((piece) => piece.type === type));
  }
  function factoryMark(piece) {
    const content = piece.artifact || {};
    if (piece.type === "adr") return content.status === "accepted" ? "Aceptado" : content.status === "proposed" ? "Propuesto" : "";
    if (piece.type === "code_change") return content.review?.status === "approved" ? "Revisado" : content.pr ? "PR abierto" : "";
    if (piece.type === "test_report") return content.status === "passed" ? "En verde" : content.status === "failed" ? "Falló" : "";
    if (piece.type === "security_report") return content.status === "clean" ? "Sin hallazgos" : content.status === "findings" ? "Con hallazgos" : "";
    if (piece.type === "automation_flow") return content.status === "active" ? "Activo" : content.status === "tested" ? "Probado" : "";
    return "";
  }
  function factoryDiffs(art) {
    return (Array.isArray(art.files) ? art.files : []).map((file) => {
      const body = String(file.diff || file.content || "").split("\n").slice(0, 40).join("\n");
      if (!body) return "";
      return `<section class="factory-file"><h4><code>${esc(file.path || "archivo")}</code></h4><pre>${esc(body)}</pre></section>`;
    }).join("");
  }
  function factoryStage(room) {
    const pieces = factoryPieces(room);
    if (pieces.length < 2) return "";
    const selected = pieces.find((piece) => piece.id === factoryFocus.get(room.id)) || pieces[pieces.length - 1];
    factoryFocus.set(room.id, selected.id);
    const steps = pieces.map((piece) => {
      const mark = factoryMark(piece);
      return `<button type="button" data-act="factory-piece" data-id="${esc(piece.id)}" aria-pressed="${piece.id === selected.id}"><strong>${FACTORY_NAME[piece.type] || esc(piece.type)}</strong>${mark ? `<small>${esc(mark)}</small>` : ""}</button>`;
    }).join("");
    const art = selected.artifact || {};
    return `<section class="factory-board"><header class="factory-head"><h3>Fábrica de software</h3><p>${esc(art.title || selected.title || "Entrega en curso")}</p></header><div class="factory-steps" role="tablist">${steps}</div><div class="factory-piece">${pieceStage(art)}${selected.type === "code_change" ? factoryDiffs(art) : ""}</div></section>`;
  }
  function pieceStage(art) {
    if (art.type === "poster" || art.type === "document" || art.headline) return poster(art);
    const summary = typeof art.summaryMarkdown === "string" ? art.summaryMarkdown : "";
    const title = pieceTitle(art);
    const lines = pieceFields(art).filter((field) => !["name", "summaryMarkdown", "title", "color"].includes(field.key) && field.value.trim()).slice(0, 8);
    const extra = summary ? "" : lines.map((field) => `<section class="piece-field"><h4>${esc(fieldLabel(field.key))}</h4>${field.value.includes("\n") || /^[-*#]/.test(field.value.trim()) ? renderPieceMarkdown(field.value) : `<p>${esc(field.value)}</p>`}</section>`).join("");
    const repeated = new RegExp("^#{1,4}\\s+" + title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*$", "im").test(summary);
    return `<article class="document-art piece-any">${repeated ? "" : `<h3>${esc(title)}</h3>`}${summary ? renderPieceMarkdown(summary) : ""}${extra}</article>`;
  }
  function roomAgents(room) {
    return (room.members || []).filter((id) => M.people[id]?.type === "agent");
  }
  function promptDock(room) {
    const agents = roomAgents(room);
    const options = agents.map((id) => `<option value="${esc(id)}">${esc(M.people[id].name)}</option>`).join("");
    return `<div class="piece-prompt"><label for="piece-prompt">${esc(t("work.ask"))}</label><textarea id="piece-prompt" rows="3" placeholder="${esc(t("work.askPlaceholder"))}">${esc(piecePrompt)}</textarea><div class="piece-prompt-row">${agents.length ? `<select id="piece-agent" aria-label="${esc(t("tag.agent"))}">${options}</select>` : `<span class="piece-prompt-note">${esc(t("work.noAgents"))}</span>`}<button type="button" class="muted-btn" data-act="piece-send">${icon("arrow-up", 12)}${esc(t("work.send"))}</button></div></div>`;
  }
  function visualEditor(art) {
    const fields = pieceFields(art);
    if (!fields.length) return "";
    return `<div class="piece-fields">${fields.map((field) => `<label>${esc(fieldLabel(field.key))}${field.kind === "text" ? `<input name="${esc(field.key)}" data-kind="text" value="${esc(field.value)}">` : `<textarea name="${esc(field.key)}" data-kind="${field.kind}" rows="${field.kind === "lines" ? 4 : 3}">${esc(field.value)}</textarea>`}</label>`).join("")}<button type="button" class="muted-btn" data-act="piece-save">${icon("check", 12)}${esc(t("dialog.save"))}</button></div>`;
  }
  function workbench(room) {
    const stage = `<div class="art-stage">${factoryStage(room) || pieceStage(room.artifact)}</div>`;
    return stage + visualEditor(room.artifact) + promptDock(room);
  }
  function deliverPieceAsk(agentId, instruction) {
    const text = String(instruction || "").trim();
    if (!text) { toast(t("work.need")); return; }
    const who = agentId && M.people[agentId] ? "@" + M.people[agentId].name + " " : "";
    const message = M.post(state, roomId, `${who}En la pieza «${pieceTitle(current().artifact)}»: ${text}`);
    if (!message) return;
    piecePrompt = "";
    if (!live && current().members.some((id) => M.people[id]?.type === "agent")) scheduleResponse(roomId, message.id);
    render();
    toast(t("work.sent"));
  }
  function parkedProjects(room) {
    const all = room.extra && room.extra.desk && room.extra.desk.projects || [];
    const activeId = room.extra && room.extra.desk && room.extra.desk.project && room.extra.desk.project.id;
    return all.filter((project) => project.id !== activeId).map((project) => {
      const tasks = project.tasks || [];
      const done = tasks.filter((item) => item.status === "listo").length;
      const count = tasks.length ? t("desk.of", { done, total: tasks.length }) : t("desk.noTasks");
      const label = t("desk.workOn");
      const workOn = label && label !== "desk.workOn" ? label : "Trabajar en este proyecto";
      return `<details class="artifact-card project-parked project-disclosure" data-project-card="${esc(project.id)}"${projectOpen(project.id, false) ? " open" : ""}>${projectCardHeader(project, count, false)}<div class="project-actions"><button type="button" class="muted-btn project-activate" data-act="activate-project" data-id="${esc(project.id)}">${esc(workOn)}</button><button type="button" class="muted-btn" data-act="archive-project" data-id="${esc(project.id)}" data-title="${esc(project.title)}">Archivar</button></div></details>`;
    }).join("");
  }
  function leadLabel() {
    const label = t("desk.lead");
    return label && label !== "desk.lead" ? label : "Responsable";
  }
  function projectLead(person) {
    if (!person || !person.name) return "";
    return `<span class="project-lead">${esc(leadLabel())} <b>${esc(person.name)}</b></span>`;
  }
  let pendingArchive = null;
  function removeLabel() {
    const label = t("desk.remove");
    return label && label !== "desk.remove" ? label : "Sacar de la mesa";
  }
  async function postDesk(path, body) {
    const result = await Api.api.post(path, body || {});
    const room = current();
    if (room && result.desk) {
      room.extra = room.extra || {};
      room.extra.desk = result.desk;
    }
    renderWork();
  }
  async function changeProject(id, action) {
    if (!live || !id) return;
    try {
      await postDesk(`/rooms/${roomId}/desk/projects/${id}/${action}`, {});
    } catch (error) {
      toast(error.message || (action === "remove" ? "No pudimos sacar ese proyecto." : "No pudimos activar ese proyecto."));
    }
  }
  async function saveProjectTitle(input) {
    const title = input.value.trim();
    const currentTitle = current()?.extra?.desk?.project?.title || "";
    if (!live || !title || title === currentTitle) return;
    try {
      await postDesk(`/rooms/${roomId}/desk/projects/${input.dataset.id}/rename`, { title });
    } catch (error) {
      input.value = currentTitle;
      toast(error.message || "No pudimos renombrar el proyecto.");
    }
  }
  async function saveTask(button) {
    const form = button.closest(".task-editor");
    if (!form) return;
    const ownerRaw = form.querySelector("[name=owner]").value;
    const [type, id] = ownerRaw.split(":");
    try {
      await postDesk(`/rooms/${roomId}/desk/tasks/${button.dataset.id}`, {
        title: form.querySelector("[name=title]").value,
        details: form.querySelector("[name=details]").value,
        status: form.querySelector("[name=status]").value,
        owner: ownerRaw ? { type, id } : null
      });
    } catch (error) {
      toast(error.message || "No pudimos guardar la tarea.");
    }
  }
  async function addTask(button) {
    const input = button.parentElement?.querySelector("[data-act=task-add-input]");
    const title = input?.value.trim() || "";
    if (title.length < 3) { toast("La tarea es demasiado corta."); return; }
    try {
      await postDesk(`/rooms/${roomId}/desk/projects/${button.dataset.id}/tasks`, { title });
    } catch (error) {
      toast(error.message || "No pudimos agregar la tarea.");
    }
  }
  function taskById(id) {
    return (current()?.extra?.desk?.tasks || []).find((task) => task.id === id);
  }
  function renderWork() {
    const r=current(),v=r.versions[0],body=$("work-body"),pin=$("work-active");
    const keepPrompt = document.activeElement?.id === "piece-prompt";
    const editingDesk = pin && pin.contains(document.activeElement) && /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName);
    keepProposalDraft();
    const summary = projectSummary(r);
    if (pin && !editingDesk) pin.innerHTML = summary;
    const parked = parkedProjects(r);
    if(!v){
      const waiting=live&&!r.loaded;
      const copy=waiting?(r.openError?t("desk.openError"):t("desk.opening")):t("desk.empty");
      body.innerHTML=parked+`<div class="artifact-card work-empty"><p class="empty-area">${esc(copy)}</p></div>`;
      return;
    }
    const p=M.people[v.author];
    body.innerHTML=parked+`<article class="artifact-card"><header class="artifact-head"><span class="art-icon">${icon(r.artifact.type==="poster"?"image":"file-text")}</span><h3>${esc(pieceTitle(r.artifact))}</h3><span class="version-tag">${esc(v.label)}</span><button class="ib" title="${esc(t("desk.expand"))}" aria-label="${esc(t("desk.expand"))}" data-act="expand">${icon("maximize-2",15)}</button></header>${workbench(r)}<footer class="artifact-actions"><span class="artifact-owner">${avatar(v.author,18)}<span>${esc(t("desk.updatedBy",{name:p.name}))}</span></span><button class="muted-btn" data-act="edit">${icon("pencil",12)}${esc(t("desk.edit"))}</button></footer></article><section class="history-section"><header class="history-head"><h3>${icon("history",15)}${esc(historyOpen?t("desk.history"):t("desk.activity"))}</h3><button data-act="history" aria-expanded="${historyOpen}">${esc(historyOpen?t("desk.closeHistory"):t("desk.viewHistory"))}</button></header>${historyOpen?`<div class="history-list">${r.versions.map((x,i)=>`<div class="history-row"><span class="version-tag">${esc(x.label)}</span><div><strong>${esc(x.note)}</strong><small>${esc(M.people[x.author].name)} · ${esc(x.time)}</small></div>${i?`<button class="muted-btn" data-act="restore" data-id="${esc(x.id)}">${esc(t("desk.restore"))}</button>`:`<span class="end version-tag">${esc(t("desk.current"))}</span>`}</div>`).join("")}</div>`:`<div class="activity"><span class="activity-marker">${icon("check",13)}</span><div><strong>${esc(p.name)}</strong> ${esc(t("desk.saved",{label:v.label}))}<small>${esc(v.note)} · ${esc(v.time)}</small></div></div>`}</section>`;
    const field = document.getElementById("piece-prompt");
    if (keepPrompt && field) { field.focus(); const pos = pieceCaret ?? field.value.length; field.setSelectionRange(pos, pos); }
  }
  function renderDraftFile() {
    const f=draftFiles.get(roomId);
    $("draft-file").innerHTML=f?`<div class="draft-file">${icon("paperclip",14)} ${esc(f.uploading?t("desk.uploading",{name:f.name}):f.name)}<button class="ib" data-act="clear-attachment" aria-label="${esc(t("desk.removeFile"))}">${icon("x",13)}</button></div>`:"";
  }
  function renderEmpty() {
    $("room-nav").innerHTML=`<p class="nav-empty">${esc(t("nav.empty"))}</p>`;
    $("room-title").textContent=t("space.noRooms");$("room-title").title="";
    $("messages").innerHTML=`<div class="empty-area"><h3>${esc(t("space.emptyTitle"))}</h3><p>${esc(t("space.emptyBody"))}</p></div>`;
    $("work-body").innerHTML="";if($("work-active"))$("work-active").innerHTML="";$("composer-region").hidden=true;
  }
  function renderHome() {
    $("app").classList.add("show-home");
    $("office-home").hidden = false;
    if ($("work-active")) $("work-active").innerHTML = "";
    document.title = "Agentic Office — Ágora";
    $("room-title").textContent = "Agentic Office";
    $("room-title").title = "Agentic Office";
    renderNav();
    const host = $("home-room-list");
    const rooms = state.rooms || [];
    host.innerHTML = rooms.length ? rooms.map(r => `<button type="button" class="home-room" data-act="room" data-id="${esc(r.id)}"><span class="home-room-icon">${icon(r.kind==="project"?"hash":r.icon,18)}</span><span><strong>${esc(r.name)}</strong><small>${esc(t(r.kind==="project"?"tag.project":"tag.department"))}${r.description?" · "+esc(r.description):""}</small></span></button>`).join("") : `<p class="home-empty">${esc(t("space.homeEmpty"))}</p>`;
  }
  function showHome() {
    if (roomId) drafts.set(roomId, $("input").value);
    roomId = null;
    viewingHome = true;
    closePopovers();
    $("app").classList.remove("nav-open");
    window.AgoraSurface?.closeMenu();
    render();
  }
  let pulseTimer = 0;
  function lastAgentAt(room, pulse) {
    const messages = room.messages || [];
    let at = pulse && pulse.agentAt ? new Date(pulse.agentAt).getTime() : 0;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i];
      const person = M.people[message.author];
      if (message.authorType === "agent" || person?.type === "agent") {
        const stamped = message.createdAt ? new Date(message.createdAt).getTime() : 0;
        if (stamped > at) at = stamped;
        break;
      }
    }
    return at;
  }
  function roomPulseState(room) {
    const running = [...jobs.values()].some((job) => job.roomId === room.id);
    const pulse = (room.extra && room.extra.pulse) || {};
    const last = (room.messages || [])[room.messages.length - 1];
    const lastAt = last && last.createdAt ? new Date(last.createdAt).getTime() : 0;
    const marked = pulse.at ? new Date(pulse.at).getTime() : 0;
    const quiet = lastAt <= marked + 2000;
    if (pulse.state === "asking" && (running || quiet)) return "asking";
    if (running || pulse.state === "active") return "active";
    if (pulse.state === "paused" && quiet) return "paused";
    const agentAt = lastAgentAt(room, pulse);
    if (agentAt && Date.now() - agentAt >= 0 && Date.now() - agentAt < 20000) return "recent";
    return "idle";
  }
  function paintPulse() {
    const node = $("room-pulse");
    if (!node) return;
    window.clearTimeout(pulseTimer);
    const room = !viewingHome && current();
    if (!room) { node.hidden = true; return; }
    node.hidden = false;
    const state = roomPulseState(room);
    const copy = {
      active: ["En curso", "Hay un proceso activo. Conviene esperar."],
      asking: ["Confirmando", "El centinela pregunta en privado si el paso quedó hecho."],
      recent: ["Respondió", "Un agente acaba de responder. Durante 20 segundos la sala sigue atenta."],
      paused: ["En pausa", "La sala ya se declaró en pausa y no hay nada corriendo. Podés intervenir."],
      idle: ["Sin procesos", "No hay nada activo. El centinela está a la espera de intervenir y la sala todavía no está en pausa. Podés intervenir."]
    }[state] || ["Sin procesos", ""];
    const labelKey = "room.pulse." + state;
    const hintKey = labelKey + ".hint";
    const label = t(labelKey);
    const hint = t(hintKey);
    node.dataset.state = state;
    node.title = hint && hint !== hintKey ? hint : copy[1];
    const text = node.querySelector(".room-pulse-label");
    if (text) text.textContent = label && label !== labelKey ? label : copy[0];
    if (state === "recent") {
      const age = Date.now() - lastAgentAt(room, room.extra && room.extra.pulse);
      pulseTimer = window.setTimeout(paintPulse, Math.max(250, 20000 - age + 40));
    }
    const pm = $("pulse-menu");
    if (pm) {
      const pulse = (room.extra && room.extra.pulse) || {};
      const pauseBtn = pm.querySelector('[data-pulse="pause"] .rail-label');
      if (pauseBtn) pauseBtn.textContent = pulse.paused ? "Reanudar agentes" : "Pausar agentes";
      const level = pulse.autonomy || "autonomous";
      pm.querySelectorAll("[data-autonomy]").forEach(b => b.setAttribute("aria-pressed", b.dataset.autonomy === level ? "true" : "false"));
    }
  }
  $("room-pulse")?.addEventListener("click", (e) => {
    e.stopPropagation();
    const pm = $("pulse-menu"), btn = $("room-pulse");
    if (!pm || !btn) return;
    const open = pm.hidden;
    pm.hidden = !open;
    btn.setAttribute("aria-expanded", open ? "true" : "false");
  });
  $("pulse-menu")?.addEventListener("click", async (e) => {
    const room = !viewingHome && current();
    if (!room) return;
    const act = e.target.closest("[data-pulse]");
    const auto = e.target.closest("[data-autonomy]");
    if (act) {
      const kind = act.dataset.pulse;
      const paused = !(room.extra && room.extra.pulse && room.extra.pulse.paused);
      const r = await fetch(`/api/v1/rooms/${room.id}/pulse/${kind}`, {
        method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" },
        body: JSON.stringify(kind === "pause" ? { paused } : {})
      });
      const res = r.ok ? await r.json().catch(() => null) : null;
      if (res && res.pulse) { room.extra = { ...(room.extra || {}), pulse: res.pulse }; paintPulse(); }
      $("pulse-menu").hidden = true;
      $("room-pulse")?.setAttribute("aria-expanded", "false");
    } else if (auto) {
      const level = auto.dataset.autonomy;
      const r = await fetch(`/api/v1/rooms/${room.id}/pulse/autonomy`, {
        method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" },
        body: JSON.stringify({ level })
      });
      const res = r.ok ? await r.json().catch(() => null) : null;
      if (res && res.pulse) { room.extra = { ...(room.extra || {}), pulse: res.pulse }; paintPulse(); }
      $("pulse-menu").hidden = true;
      $("room-pulse")?.setAttribute("aria-expanded", "false");
    }
  });
  document.addEventListener("click", (e) => {
    const pm = $("pulse-menu");
    if (pm && !pm.hidden && !e.target.closest("#pulse-menu") && !e.target.closest("#room-pulse")) {
      pm.hidden = true;
      $("room-pulse")?.setAttribute("aria-expanded", "false");
    }
  });
  function render() {
    window.AgoraI18n?.apply();
    paintPulse();
    renderPill();
    window.AgoraApprovals?.paint?.();
    if (viewingHome) { renderHome(); window.AgoraSurface?.update(); return; }
    $("app").classList.remove("show-home");
    $("office-home").hidden = true;
    if(!current()){renderEmpty();window.AgoraSurface?.update();return;}
    renderHeader();renderNav();renderChat();renderWork();renderDraftFile();window.AgoraSurface?.update();
  }
  function closePopovers(){$("mention-pop").hidden=true;$("workspace-pop").hidden=true;$("sidebar").querySelector(".workspace").setAttribute("aria-expanded","false");window.AgoraSurface?.closeMenu();}
  let decisionAnchor = null;
  function foldText(value) {
    return String(value || "").normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  }
  function decisionMessage(room, anchor) {
    const messages = room?.messages || [];
    if (!messages.length) return null;
    const quotes = [...String(anchor.message || "").matchAll(/«([^»]{3,160})»/g)].map((match) => foldText(match[1]));
    const title = foldText(anchor.title);
    const words = foldText(anchor.message).split(/[^a-z0-9]+/).filter((word) => word.length > 5);
    let best = null;
    let bestScore = 0;
    for (const message of messages) {
      const text = foldText(message.text);
      if (!text) continue;
      let score = 0;
      if (title.length > 6 && text.includes(title)) score += 6;
      for (const quote of quotes) {
        if (text.includes(quote)) score += 8;
        const head = quote.split("·")[0].trim();
        if (head.length > 5 && text.includes(head)) score += 4;
      }
      const hits = words.filter((word) => text.includes(word)).length;
      if (hits >= 2) score += hits;
      if (score > bestScore) { bestScore = score; best = message; }
    }
    if (best) return best;
    const at = anchor.at ? new Date(anchor.at).getTime() : 0;
    if (at) {
      const before = messages.filter((message) => new Date(message.createdAt).getTime() <= at + 60_000);
      if (before.length) return before.at(-1);
    }
    return messages.at(-1) || null;
  }
  function revealDecision() {
    const anchor = decisionAnchor;
    if (!anchor || anchor.roomId !== roomId) return;
    const message = (anchor.messageId && (current()?.messages || []).find((entry) => entry.id === anchor.messageId)) || decisionMessage(current(), anchor);
    decisionAnchor = null;
    const board = $("messages");
    if (!message) { board.scrollTop = board.scrollHeight; return; }
    const node = board.querySelector(`.msg-part[data-id="${CSS.escape(message.id)}"]`);
    if (!node) { board.scrollTop = board.scrollHeight; return; }
    node.classList.add("is-anchor");
    node.scrollIntoView({ block: "center", inline: "nearest" });
  }
  let openSeq = 0;
  async function openRoom(id) {
    const room=M.getRoom(state,id);
    if(!room)return;
    const seq=++openSeq;
    viewingHome = false;
    noteRoomUse(id);
    room.openError="";
    const previousRoomId = roomId;
    if (previousRoomId !== id) editingProposalId = null;
    if (previousRoomId !== id) proposalDraft = null;
    drafts.set(roomId,$("input").value);roomId=id;tab="chat";historyOpen=false;
    try{sessionStorage.setItem("agora.openRoom",id);}catch{}
    $("input").value=drafts.get(id)||"";closePopovers();$("app").classList.remove("nav-open");render();
    if(live){
      try{await M.openRoom(id);}catch(error){
        if(seq!==openSeq||roomId!==id)return;
        room.openError=error.message||"No pudimos abrir la sala.";
        toast(room.openError);
      }
      if(seq!==openSeq||roomId!==id)return;
      render();
      if(room.loaded){
        if(decisionAnchor?.roomId===id)revealDecision();
        else $("messages").scrollTop=$("messages").scrollHeight;
      }
    }else{
      $("messages").scrollTop=current().messages.some(m=>m.replyTo)?$("messages").scrollHeight:0;
    }
    $("work-body").scrollTop=0;
  }
  function onLiveChange(id,event) {
    const type=event?.type||"";
    if(type.startsWith("agent.job_")){
      const payload=event.data?.payload||{},job=payload.job,key=job?.id;
      const inferenceUnavailable=inferenceFailures.has((payload.error||job?.error)?.code);
      if(key){
        const code=(payload.error||job?.error)?.code;
        const quota=code==="llm_provider_quota";
        const en=M.me?.locale==="en";
        const absence=code==="llm_rate_limit"?(en?"can’t reply right now: the provider is temporarily limiting requests.":"no puede responder ahora: el proveedor limitó temporalmente las solicitudes."):quota?(en?"can't reply: that model account is out of quota.":"no puede responder: la cuenta de ese modelo se quedó sin cuota."):absenceLines[key.charCodeAt(key.length-1)%absenceLines.length];
        if(type==="agent.job_started")trackAgentJob(key,id,job.agentId);
        if(type==="agent.job_progress"){
          if(payload.retrying && inferenceUnavailable)trackAgentJob(key,id,job.agentId,absence);
          else if(!payload.retrying){
            if(!jobs.has(key))trackAgentJob(key,id,job.agentId);
            const tracked=jobs.get(key);
            tracked.absence=undefined;
            tracked.phase=job.progress?.message||"";
            tracked.tool=job.progress?.tool||"";
            tracked.activity=typeof job.progress?.activity==="string"?job.progress.activity:"";
            tracked.writing=tracked.phase==="Escribiendo";
            if(tracked.tool){tracked.draft="";tracked.provisional=false;}
            if(job.progress?.provisional&&job.progress?.text){
              tracked.provisional=true;
              tracked.draft=String(job.progress.text);
            }else if(tracked.writing&&job.progress?.text){
              tracked.provisional=false;
              tracked.draft=String(job.progress.text);
            }
          }
        }
        if(type==="agent.job_finished" && payload.result?.messageId && payload.result?.model){
          const message=M.getRoom(state,id)?.messages.find(entry=>entry.id===payload.result.messageId);
          if(message)message.inferenceModel=payload.result.model;
        }
        if(type==="agent.job_finished"||type==="agent.job_failed")jobs.delete(key);
        if(type==="agent.job_started"){
          const room=M.getRoom(state,id);
          if(room && room.extra?.pulse?.state!=="asking"){
            room.extra=room.extra||{};
            room.extra.pulse={...(room.extra.pulse||{}), state:"active", at:new Date().toISOString()};
          }
        }
        if((type==="agent.job_finished"||type==="agent.job_failed") && ![...jobs.values()].some((job)=>job.roomId===id)){
          const room=M.getRoom(state,id);
          if(room?.extra?.pulse?.state==="active") room.extra.pulse={...(room.extra.pulse||{}), state:"idle", at:room.extra.pulse.at||null};
        }
        if(type==="agent.job_failed"&&inferenceUnavailable)trackAgentJob(key,id,job.agentId,absence,true);
      }
      if(type==="agent.job_failed"&&!inferenceUnavailable)toast(payload.error?.message||"Un agente no pudo terminar su tarea.");
    }
    if(type==="message.created"){
      const authorId=event.data?.payload?.message?.author?.id;
      if(authorId)for(const tracked of jobs.values()){if(tracked.roomId===id&&tracked.agentId===authorId){tracked.draft="";tracked.provisional=false;}}
    }
    if(type==="tool.approval_requested")toast("Un agente pide aprobación para usar una herramienta. La ves en Avisos.");
    if(type.startsWith("workflow.")||type.startsWith("alert.")||type.startsWith("tool.approval_")||type==="desk.updated"||type==="room.member_removed")window.AgoraApprovals?.refresh();
    window.AgoraSurface?.notify(id,event);
    if (!viewingHome && id === roomId) {
      const liveJob = event?.data?.payload?.job;
      const tool = String(liveJob?.progress?.tool || "");
      const author = event?.data?.payload?.revision?.author;
      if (type === "agent.job_progress" && tool.includes("artifact")) pulseRoomFrame();
      if ((type === "artifact.revision_created" || type === "artifact.created") && author?.type === "agent") pulseRoomFrame();
    }
    if (viewingHome) { renderHome(); return; }
    if(!current()){render();return;}
    if(!M.getRoom(state,roomId)){roomId=state.rooms[0]?.id;render();return;}
    paintPulse();
    if(id!==roomId){renderNav();return;}
    const board=$("messages"),nearBottom=board.scrollHeight-board.scrollTop-board.clientHeight<120;
    renderHeader();renderChat(nearBottom&&(type==="message.created"||type==="message.sent"||type==="snapshot"||type.startsWith("agent.job_")));renderWork();
    if (speakAloud && type === "message.created" && id === roomId) {
      const message = event?.data?.payload?.message;
      if (message?.author?.type === "agent" && message.text) speakText(message.text);
    }
  }
  function speakText(text) {
    if (!window.speechSynthesis) { toast("Este navegador no lee en voz alta."); return; }
    const utter = new SpeechSynthesisUtterance(String(text).slice(0, 1800));
    utter.lang = "es-AR";
    const voice = window.speechSynthesis.getVoices().find((item) => item.lang && item.lang.toLowerCase().startsWith("es"));
    if (voice) utter.voice = voice;
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(utter);
  }
  function markVoice(id, on) {
    const button = $(id);
    if (!button) return;
    button.classList.toggle("is-on", on);
    button.setAttribute("aria-pressed", String(on));
  }
  function dictate() {
    const Ctor = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Ctor) { toast("Este navegador no dicta. En Chrome se puede."); return; }
    if (recognition) { recognition.stop(); return; }
    const rec = new Ctor();
    recognition = rec;
    rec.lang = "es-AR";
    rec.interimResults = true;
    rec.continuous = true;
    const base = $("input").value;
    let finalText = "";
    rec.onresult = (event) => {
      let interim = "";
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const piece = event.results[i][0].transcript;
        if (event.results[i].isFinal) finalText += piece;
        else interim += piece;
      }
      const spoken = (finalText + interim).trim();
      const prefix = base && spoken && !/\s$/.test(base) ? `${base} ` : base;
      $("input").value = prefix + spoken;
      fitComposer();
      $("send").disabled = !$("input").value.trim() && !draftFiles.get(roomId);
    };
    rec.onend = () => { recognition = null; markVoice("dictate", false); };
    rec.onerror = () => { recognition = null; markVoice("dictate", false); toast("No pudimos usar el micrófono."); };
    markVoice("dictate", true);
    try { rec.start(); } catch { recognition = null; markVoice("dictate", false); toast("No pudimos usar el micrófono."); }
  }
  function scheduleResponse(id,messageId,delay=450) {
    if(jobs.has(messageId))return;
    const room=M.getRoom(state,id), message=room?.messages.find(m=>m.id===messageId);
    if(!message)return;
    trackAgentJob(messageId,id,M.respondingMember(room,message.text));
    setTimeout(()=>{
      try {M.respond(state,id,messageId);} finally {jobs.delete(messageId);}
      if(roomId===id){renderChat(true);renderWork();if(M.lastSaveSucceeded===false)toast("Almacenamiento lleno");}
    },delay);
  }
  function send() {
    const r=current(),text=$("input").value,file=draftFiles.get(roomId);
    if(file?.uploading){toast("Esperá a que termine de subir el archivo.");return;}
    const message=M.post(state,roomId,text,file);
    if(!message)return;
    $("input").value="";drafts.delete(roomId);draftFiles.delete(roomId);closePopovers();renderDraftFile();
    if(!live&&r.members.some(id=>M.people[id].type==="agent"))scheduleResponse(roomId,message.id);
    if(M.lastSaveSucceeded===false)toast("Almacenamiento lleno");
    renderChat(true);$("input").focus();
  }
  async function attach(event) {
    const file=event.target.files[0];event.target.value="";if(!file)return;
    await attachFile(file);
  }
  async function attachFile(file) {
    const original=roomId;if(!file)return;
    try{
      let attachment;
      if(live){
        draftFiles.set(original,{name:file.name,uploading:true});renderDraftFile();
        const dto=await M.uploadFile(original,file);
        attachment={name:dto.name,type:dto.mime,size:dto.size,fileId:dto.id};
      }else attachment=await window.AgoraMedia.prepare(file);
      draftFiles.set(original,attachment);
      if(original===roomId){renderDraftFile();$("send").disabled=false;$("input").focus();}
    }catch(error){draftFiles.delete(original);renderDraftFile();toast(error.message||"No se pudo adjuntar el archivo.");}
  }
  function openRemote(file) {
    window.AgoraMedia.open({name:file.name,type:file.type||file.mime,size:file.size,remote:()=>M.fileUrl(roomId,file.fileId||file.id)},toast);
  }
  function showPiece(version) {
    if(!version)return;
    dialog("expand",{...current(),artifact:version.artifact,name:current().name+" · "+version.label});
  }
  function setTab(value) {tab=value;closePopovers();renderChat();if(value!=="work")$("messages").scrollTop=0;}
  async function setLocale(next) {
    if (next !== "es" && next !== "en") return;
    if (live) {
      try {
        const body = await Api.api.put("/account/locale", { locale: next });
        if (M.me) M.me.locale = body.locale;
      } catch (error) {
        toast(error.message || t("dialog.saved"));
        return;
      }
    }
    await window.AgoraI18n?.load(next);
    render();
  }
  let setupSoulVersion = 0;
  let setupFields = {};
  function showSetup(step) {
    const dlg = $("setup");
    dlg.querySelectorAll("[data-step]").forEach((node) => { node.hidden = Number(node.dataset.step) !== step; });
  }
  function paintOrg(name) {
    const label = $("workspace-name");
    if (label && name) label.textContent = name;
  }
  async function openSetup() {
    if (!live) { toast("La puesta en marcha guarda en el servidor. Entrá con tu usuario."); return; }
    if (M.me?.orgRole !== "admin") { toast("Sólo quien administra la empresa puede hacer la puesta en marcha."); return; }
    const dlg = $("setup");
    try {
      const [org, soul, listed] = await Promise.all([
        Api.api.get("/organization"),
        Api.api.get("/soul/default"),
        Api.api.get("/model-providers")
      ]);
      dlg.querySelector("[name=name]").value = org.organization?.name || "";
      dlg.querySelector("[name=summary]").value = org.organization?.summary || "";
      setupFields = soul.soul?.fields || {};
      dlg.querySelector("[name=purpose]").value = setupFields.purpose || "";
      dlg.querySelector("[name=voice]").value = setupFields.voice || "";
      setupSoulVersion = soul.soul?.version || 0;
      paintOrg(org.organization?.name);
      const saved = (listed.providers || []).find((item) => item.source !== "env" && item.hasCredential);
      const existing = $("setup-existing");
      existing.hidden = !saved;
      existing.textContent = saved ? `Ya está guardada la conexión «${saved.name}». Si pegás otra clave, reemplaza esa.` : "";
    } catch (error) {
      toast(error.message || "No pudimos leer la empresa.");
      return;
    }
    showSetup(1);
    window.AgoraI18n?.apply(dlg);
    if (!dlg.open) dlg.showModal();
  }
  async function saveSetup(withKey) {
    const dlg = $("setup");
    const name = dlg.querySelector("[name=name]").value.trim();
    const summary = dlg.querySelector("[name=summary]").value.trim();
    const purpose = dlg.querySelector("[name=purpose]").value.trim();
    const voice = dlg.querySelector("[name=voice]").value.trim();
    if (!name) { showSetup(1); toast("Falta el nombre de la empresa."); return; }
    try {
      const { organization } = await Api.api.put("/organization", { name, summary });
      const savedSoul = await Api.api.put("/soul/default", {
        baseVersion: setupSoulVersion,
        markdown: summary,
        note: "Puesta en marcha",
        fields: { ...setupFields, purpose, voice }
      });
      setupSoulVersion = savedSoul.soul?.version || setupSoulVersion;
      setupFields = savedSoul.soul?.fields || setupFields;
      paintOrg(organization.name);
      const done = $("setup-done");
      if (withKey) {
        const kind = dlg.querySelector("[name=kind]").value;
        const connection = dlg.querySelector("[name=connection]").value.trim();
        const key = dlg.querySelector("[name=key]").value.trim();
        dlg.querySelector("[name=key]").value = "";
        if (!connection || !key) { toast("Faltan el nombre de la conexión o la clave."); return; }
        const listed = await Api.api.get("/model-providers");
        const existing = (listed.providers || []).find((item) => item.kind === kind && item.source !== "env");
        const payload = { kind, name: connection, apiKey: key };
        const saved = existing
          ? await Api.api.put("/model-providers/" + encodeURIComponent(existing.id), payload)
          : await Api.api.post("/model-providers", payload);
        const { result } = await Api.api.post("/model-providers/" + encodeURIComponent(saved.provider.id) + "/test", {});
        done.textContent = result.ok
          ? "Guardamos la empresa, el Soul y la conexión. La prueba respondió."
          : "Guardamos la empresa, el Soul y la clave. La prueba falló: " + ((result.error && result.error.message) || "revisá el proveedor.");
      } else {
        done.textContent = "Guardamos el nombre, a qué se dedica la empresa y cómo hablan los agentes.";
      }
      showSetup(4);
    } catch (error) {
      if (error.status === 409) {
        try {
          const soul = await Api.api.get("/soul/default");
          setupSoulVersion = soul.soul?.version || 0;
          setupFields = soul.soul?.fields || setupFields;
        } catch {}
        toast("El Soul cambió mientras lo editabas. Volvé a guardar.");
        return;
      }
      toast(error.message || "No se pudo guardar.");
    }
  }
  if (live) Api.api.get("/organization").then(({ organization }) => paintOrg(organization?.name)).catch(() => {});
  $("app").addEventListener("click",e=>{
    const button=e.target.closest("[data-act]");if(!button){closePopovers();return;}
    const a=button.dataset.act,id=button.dataset.id,r=current();
    if(!["mention","workspace","insert-mention","room-menu"].includes(a))closePopovers();
    if(!r&&!["menu","create","create-project","create-department","profile","account","about","workspace","search","admin","motion","brand-motion","home","home-rooms","room","retry-room","locale","setup","setup-next","setup-browse","setup-save","setup-close"].includes(a))return;
    switch(a){
      case "room":openRoom(id);break;
      case "retry-room":openRoom(roomId);break;
      case "home":showHome();break;
      case "home-rooms":$("home-rooms")?.scrollIntoView({block:"start"});break;
      case "setup": openSetup(); break;
      case "setup-next": showSetup(Number(button.dataset.to)); break;
      case "setup-browse": {
        const kind = $("setup").querySelector("[name=kind]").value;
        window.open(kind === "gemini" ? "https://aistudio.google.com/apikey" : "https://chatgpt.com/", "_blank", "noopener");
        toast(kind === "gemini" ? "Creá la clave en AI Studio. Empieza con AIza." : "Iniciá sesión. El token de Codex no vuelve solo: pegalo en el campo.");
        break;
      }
      case "setup-save": saveSetup(button.dataset.key === "1"); break;
      case "setup-close": $("setup").close(); if (button.dataset.rooms) $("home-rooms")?.scrollIntoView({ block: "start" }); break;
      case "menu":$("app").classList.toggle("nav-open");break;
      case "workspace":{
        const pop=$("workspace-pop");pop.hidden=!pop.hidden;button.setAttribute("aria-expanded",String(!pop.hidden));
        pop.innerHTML=`<div>${esc(t("space.rooms", { n: state.rooms.length }))}</div><button data-act="create">${esc(t("space.create"))}</button><button data-act="motion" aria-pressed="${reduceMotion}">${esc(t("space.motion"))}</button><button data-act="brand-motion" aria-pressed="${pauseBrand}">${esc(t("space.logo"))}</button>${live && M.me.orgRole==="admin" ? `<button data-act="admin">${esc(t("space.admin"))}</button>` : ""}`;break;
      }
      case "brand-motion":
        pauseBrand=!pauseBrand;
        $("app").classList.toggle("pause-brand",pauseBrand);
        try { localStorage.setItem(brandMotionKey,pauseBrand?"1":"0"); } catch {}
        toast(pauseBrand?"Logo en pausa":"Logo animado activado");
        break;
      case "motion":
        reduceMotion=!reduceMotion;
        $("app").classList.toggle("reduce-chat-motion",reduceMotion);
        try { localStorage.setItem(motionPreferenceKey,reduceMotion?"1":"0"); } catch {}
        toast(reduceMotion ? "Movimiento reducido activado" : "Animaciones según tu sistema");
        break;
      case "admin":if(live && M.me.orgRole==="admin")window.openAgoraAdmin();break;
      case "locale": setLocale(button.dataset.locale); break;
      case "profile": {
        const open = $("rail-menu")?.hidden !== false;
        setRailMenu(open);
        if (open) holdSidebar();
        else releaseSidebar();
        break;
      }
      case "account": setRailMenu(false); dialog(live?"account":"members"); break;
      case "search":case "members":case "about":case "expand":case "edit":case "create":dialog(a);break;
      case "create-project":case "create-department":dialog("create");$("dialog").querySelector(`input[name="kind"][value="${a.slice(7)}"]`).checked=true;break;
      case "chat":case "files":case "work":setTab(a);break;
      case "history":historyOpen=!historyOpen;renderWork();if(historyOpen)$("work-body").querySelector(".history-section").scrollIntoView({block:"nearest"});break;
      case "activate-project": changeProject(button.dataset.id, "activate"); break;
      case "remove-project": changeProject(button.dataset.id, "remove"); break;
      case "archive-project": {
        pendingArchive = { id: button.dataset.id, title: button.dataset.title || "este proyecto" };
        const copy = $("archive-copy");
        if (copy) copy.textContent = `¿Archivar «${pendingArchive.title}»? Sale de la mesa y no vuelve a aparecer solo.`;
        $("archive-project")?.showModal();
        break;
      }
      case "archive-cancel": $("archive-project")?.close(); pendingArchive = null; break;
      case "archive-confirm": {
        const target = pendingArchive;
        $("archive-project")?.close();
        pendingArchive = null;
        if (target?.id) changeProject(target.id, "remove");
        break;
      }
      case "task-open": openTaskId = openTaskId === button.dataset.id ? null : button.dataset.id; renderWork(); break;
      case "task-check": {
        const task = taskById(button.dataset.id);
        if (!task) break;
        postDesk(`/rooms/${roomId}/desk/tasks/${task.id}`, { status: task.status === "listo" ? "pendiente" : "listo" }).catch((error) => toast(error.message || "No pudimos actualizar la tarea."));
        break;
      }
      case "task-save": saveTask(button); break;
      case "task-add": addTask(button); break;
      case "plan-analyze": {
        if (!id) break;
        if (!live) { toast("El análisis del plan se guarda en el servidor."); break; }
        button.disabled = true;
        Api.api.post(`/rooms/${roomId}/desk/projects/${id}/plan/analyze`, {})
          .then((result) => {
            if (result.desk && r) { r.extra = r.extra || {}; r.extra.desk = result.desk; }
            editingProposalId = null;
            proposalDraft = null;
            renderWork();
            toast("Propuesta lista para revisar.");
          })
          .catch((error) => { toast(error.message || "No pudimos analizar el plan."); button.disabled = false; });
        break;
      }
      case "proposal-edit": {
        const proposal = r?.extra?.desk?.pendingProposal;
        if (!proposal || proposal.id !== id) break;
        startProposalDraft(proposal);
        renderWork();
        $("work-active")?.querySelector("[data-change-field]")?.focus();
        break;
      }
      case "proposal-save": {
        keepProposalDraft();
        editingProposalId = null;
        renderWork();
        toast("Cambios guardados. Revisalos y aceptá la propuesta.");
        break;
      }
      case "proposal-cancel": {
        editingProposalId = null;
        proposalDraft = null;
        renderWork();
        break;
      }
      case "proposal-accept": {
        if (!id) break;
        if (!live) { toast("Aceptar la propuesta se guarda en el servidor."); break; }
        keepProposalDraft();
        const proposal = r?.extra?.desk?.pendingProposal;
        if (!proposal || proposal.id !== id) break;
        const changes = proposalDraftChanges(proposal);
        if (!changes.length) { toast("Dejá al menos un cambio marcado para aplicar."); break; }
        button.disabled = true;
        Api.api.post(`/rooms/${roomId}/desk/proposals/${id}/accept`, { changes })
          .then((result) => {
            if (result.desk && r) { r.extra = r.extra || {}; r.extra.desk = result.desk; }
            editingProposalId = null;
            proposalDraft = null;
            renderWork();
            toast("Plan actualizado.");
          })
          .catch((error) => { toast(error.message || "No pudimos aceptar la propuesta."); button.disabled = false; });
        break;
      }
      case "proposal-discard": {
        if (!id) break;
        if (!live) { toast("Descartar la propuesta se guarda en el servidor."); break; }
        button.disabled = true;
        Api.api.post(`/rooms/${roomId}/desk/proposals/${id}/discard`, {})
          .then((result) => {
            if (result.desk && r) { r.extra = r.extra || {}; r.extra.desk = result.desk; }
            editingProposalId = null;
            proposalDraft = null;
            renderWork();
            toast("Propuesta descartada. Las tareas no cambiaron.");
          })
          .catch((error) => { toast(error.message || "No pudimos descartar la propuesta."); button.disabled = false; });
        break;
      }
      case "factory-piece": factoryFocus.set(roomId, id); renderWork(); break;
      case "piece-send": deliverPieceAsk(document.getElementById("piece-agent")?.value, piecePrompt); break;
      case "piece-save": {
        const patch = {};
        for (const field of document.querySelectorAll(".piece-fields [name]")) patch[field.name] = field.dataset.kind === "lines" ? field.value.split(/\n/).map((line) => line.trim()).filter(Boolean) : field.value;
        Promise.resolve(M.edit(state, roomId, patch, "Retoque en la mesa")).then((version) => { render(); toast(version ? t("work.saved", { label: version.label }) : t("work.unchanged")); }).catch((error) => { render(); toast(error.message); });
        break;
      }
      case "piece":showPiece(r.versions.find(v=>v.id===id));break;
      case "restore":Promise.resolve(M.restore(state,roomId,id)).then(v=>{render();toast(v?"Versión restaurada como "+v.label:"Esta versión ya está activa");}).catch(error=>{render();toast(error.message);});break;
      case "send":send();break;
      case "attach":$("file-input").click();break;
      case "credential": M.post(state, roomId, "⟦credencial⟧"); renderChat(true); break;
      case "credential-browse": {
        const url = button.closest("form")?.dataset?.browse || "https://chatgpt.com/";
        window.open(url, "_blank", "noopener");
        toast("Iniciá sesión en el sitio del proveedor y copiá el token al campo. No vuelve solo al chat.");
        break;
      }
      case "credential-save": {
        const form = button.closest("form");
        const kind = form.kind.value;
        const name = form.name.value.trim();
        const key = form.key.value.trim();
        form.key.value = "";
        if (!name || !key) { toast("Faltan el nombre o la clave."); break; }
        Promise.resolve().then(async () => {
          const listed = await Api.api.get("/model-providers");
          const providers = listed.providers || [];
          const existing = providers.find((item) => item.kind === kind && item.source !== "env");
          const payload = { kind, name, apiKey: key };
          const saved = existing
            ? await Api.api.put("/model-providers/" + encodeURIComponent(existing.id), payload)
            : await Api.api.post("/model-providers", payload);
          const { result } = await Api.api.post("/model-providers/" + encodeURIComponent(saved.provider.id) + "/test", {});
          toast(result.ok ? "Credencial guardada. La prueba respondió." : "Guardada. La prueba falló: " + (result.error && result.error.message ? result.error.message : "revisá el proveedor."));
        }).catch((error) => toast(error.message || "No se pudo guardar."));
        break;
      }
      case "ui-link":window.open(button.dataset.url,"_blank","noopener");break;
      case "ui-action":{const bid=button.dataset.id||"";if(bid.startsWith("approve:")){const aid=bid.slice(8);Api.api.post(`/rooms/${roomId}/approvals/${aid}/approve`,{}).then(()=>renderChat(true)).catch((e)=>toast(e.message||"No se pudo aprobar."));}else if(bid.startsWith("reject:")){const aid=bid.slice(7);Api.api.post(`/rooms/${roomId}/approvals/${aid}/reject`,{}).then(()=>renderChat(true)).catch((e)=>toast(e.message||"No se pudo rechazar."));}else{toast("Acción no disponible.");}break;}
      case "ui-suggestion":{const input=$("input");input.value=button.dataset.text;input.focus();break;}
      case "secret-save":{const form=button.closest("form");const name=button.dataset.name;const value=form?form.querySelector("input")?.value.trim():"";if(!value){toast("El valor está vacío.");break;}Promise.resolve().then(async()=>{await Api.api.put("/secrets/"+encodeURIComponent(name),{value});toast("Secreto guardado.");}).catch((e)=>toast(e.message||"No se pudo guardar."));break;}
      case "dictate":dictate();break;
      case "speak-toggle":
        speakAloud=!speakAloud;
        try { sessionStorage.setItem("agora.speak", speakAloud ? "1" : "0"); } catch {}
        markVoice("speak-toggle", speakAloud);
        if (!speakAloud && window.speechSynthesis) window.speechSynthesis.cancel();
        toast(speakAloud ? "Voy a leer las respuestas nuevas." : "Lectura en voz alta desactivada.");
        break;
      case "speak":{
        const spoken=r.messages.find(m=>m.id===id);
        if(spoken?.text)speakText(spoken.text);
        break;
      }
      case "clear-attachment":draftFiles.delete(roomId);renderDraftFile();renderChat();break;
      case "open-file":{const m=r.messages.find(m=>m.id===id);if(m?.attachment)m.attachment.fileId&&live?openRemote(m.attachment):window.AgoraMedia.open(m.attachment,toast);break;}
      case "open-drive":{const f=r.drive.files.find(f=>f.id===id);if(f)openRemote(f);break;}
      case "surface":window.AgoraSurface?.open(button.dataset.panel,button);break;
      case "mention":{
        const pop=$("mention-pop");pop.hidden=!pop.hidden;
        pop.innerHTML=r.members.filter(id=>id!==M.currentUser).map(id=>`<button data-act="insert-mention" data-id="${esc(id)}">${avatar(id,22)}${esc(M.people[id].name)}</button>`).join("")||'<button data-act="members">Invitar participantes</button>';break;
      }
      case "insert-mention":{
        const input=$("input"),position=input.selectionStart;
        input.setRangeText((position>0&&!/\s/.test(input.value[position-1])?" ":"")+"@"+M.people[id].name+" ",position,input.selectionEnd,"end");
        fitComposer();
        closePopovers();input.focus();$("send").disabled=false;break;
      }
    }
  });
  function fitComposer() {
    const input = $("input");
    // El tirador nativo guarda la altura manual en el estilo en línea.
    if (input.style.height || !input.clientWidth) return;
    const css = getComputedStyle(input);
    const line = parseFloat(css.lineHeight);
    const padding = parseFloat(css.paddingTop) + parseFloat(css.paddingBottom);
    const minimum = Math.ceil(line + padding);
    const automaticLimit = Math.ceil(line * 3 + padding);
    input.style.setProperty("--composer-height", minimum + "px");
    input.style.setProperty("--composer-height", Math.min(input.scrollHeight, automaticLimit) + "px");
  }

  $("input").addEventListener("input", e => {
    $("send").disabled = !e.target.value.trim() && !draftFiles.get(roomId);
    fitComposer();
  });
  let composerWidth = 0;
  new ResizeObserver(([entry]) => {
    const width = entry.contentRect.width;
    if (width === composerWidth) return;
    composerWidth = width;
    fitComposer();
  }).observe($("input"));
  $("work-body").addEventListener("input", (event) => {
    if (event.target.id !== "piece-prompt") return;
    piecePrompt = event.target.value;
    pieceCaret = event.target.selectionStart;
  });
  $("work-active")?.addEventListener("input", (event) => {
    if (event.target?.dataset?.changeField || event.target?.dataset?.changeInclude !== undefined) updateProposalDraftField(event.target);
  });
  $("work-active")?.addEventListener("change", (event) => {
    if (event.target?.dataset?.changeField || event.target?.dataset?.changeInclude !== undefined) updateProposalDraftField(event.target);
  });
  $("work-active")?.addEventListener("submit", (event) => event.preventDefault());
  $("work-active")?.addEventListener("focusout", (event) => {
    if (event.target?.dataset?.act === "project-title") saveProjectTitle(event.target);
  });
  $("work-active")?.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey) return;
    if (event.target?.dataset?.act === "project-title") { event.preventDefault(); event.target.blur(); }
    if (event.target?.dataset?.act === "task-add-input") {
      event.preventDefault();
      event.target.closest(".task-add")?.querySelector("[data-act=task-add]")?.click();
    }
  });
  $("input").addEventListener("keydown",e=>{if(e.key==="Enter"&&!e.shiftKey&&!e.isComposing){e.preventDefault();send();}});
  $("file-input").addEventListener("change",attach);
  $("input").addEventListener("paste", (event) => {
    const items = [...(event.clipboardData?.items || [])];
    const image = items.find((item) => item.type.startsWith("image/"));
    if (!image) return;
    const file = image.getAsFile();
    if (!file) return;
    event.preventDefault();
    const named = file.name && file.name !== "image.png" ? file : new File([file], `captura-${Date.now()}.png`, { type: file.type || "image/png" });
    void attachFile(named);
  });
  markVoice("speak-toggle", speakAloud);
  document.addEventListener("keydown",e=>{
    if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==="k"){e.preventDefault();dialog("search");}
    if(e.key==="Escape"){closePopovers();$("app").classList.remove("nav-open");}
  });
  window.addEventListener("resize",()=>{if(window.innerWidth>760&&tab==="work")setTab("chat");});
  if(!live)window.addEventListener("storage",e=>{if(e.key!==M.storageKey)return;state=M.load();if(!M.getRoom(state,roomId))roomId=state.rooms[0].id;render();});
  window.addEventListener("agora-room-deleted", (event) => {
    const id = event.detail?.id;
    if (!id) return;
    state.rooms = state.rooms.filter((room) => room.id !== id);
    if (roomId === id) roomId = state.rooms[0]?.id;
    render();
  });
  document.querySelectorAll("[data-icon]").forEach(node=>{node.innerHTML=icon(node.dataset.icon,node.dataset.icon==="arrow-up"?18:16);});
  mountHomeCarousel();
  function mountHomeCarousel() {
    const root = document.querySelector(".home-carousel");
    if (!root) return;
    const slides = [...root.querySelectorAll(".home-slide")];
    const dots = [...root.querySelectorAll(".home-dot")];
    let index = 0;
    let timer = 0;
    const show = (next) => {
      index = (next + slides.length) % slides.length;
      slides.forEach((slide, i) => {
        const on = i === index;
        slide.classList.toggle("is-on", on);
        slide.hidden = !on;
      });
      dots.forEach((dot, i) => {
        dot.classList.toggle("is-on", i === index);
        dot.setAttribute("aria-selected", String(i === index));
      });
    };
    const start = () => {
      window.clearInterval(timer);
      timer = window.setInterval(() => show(index + 1), 4000);
    };
    root.querySelector("[data-car=prev]").addEventListener("click", () => { show(index - 1); start(); });
    root.querySelector("[data-car=next]").addEventListener("click", () => { show(index + 1); start(); });
    dots.forEach((dot, i) => dot.addEventListener("click", () => { show(i); start(); }));
    root.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
      event.preventDefault();
      show(index + (event.key === "ArrowRight" ? 1 : -1));
      start();
    });
    show(0);
    start();
  }
  $("profile-avatar").innerHTML=avatar(M.currentUser,32);
  if(live){
    const me=M.me,profile=$("sidebar").querySelector(".profile");
    profile.querySelector("strong").textContent=me.name;profile.querySelector("small").textContent=me.orgRole==="admin"?t("role.admin"):(me.title||t("role.member"));
    if(M.space?.name)$("sidebar").querySelector(".workspace strong").textContent=M.space.name;
    document.body.classList.add("is-live");
  }
  renderPill();
  $("input").maxLength=12000;
  window.AgoraSurface?.init({live,M,api:Api,current:()=>M.getRoom(state,roomId),icon,avatar,esc,toast,openFile:openRemote,openLocalFile:attachment=>window.AgoraMedia.open(attachment,toast)});
  render();
  let sidebarHoldTimer = 0;
  function holdSidebar() {
    window.clearTimeout(sidebarHoldTimer);
    sidebar.classList.add("sidebar-hold");
    sidebar.setAttribute("aria-expanded", "true");
  }
  function releaseSidebar() {
    window.clearTimeout(sidebarHoldTimer);
    sidebarHoldTimer = window.setTimeout(() => {
      if (sidebar.matches(":hover") || sidebar.contains(document.activeElement)) return;
      setRailMenu(false);
      sidebar.classList.remove("sidebar-hold");
      setSidebarRail(true);
    }, 5000);
  }
  sidebar.addEventListener("mouseenter", holdSidebar);
  sidebar.addEventListener("mouseleave", releaseSidebar);
  sidebar.addEventListener("focusin", holdSidebar);
  sidebar.addEventListener("focusout", (event) => {
    if (!sidebar.contains(event.relatedTarget)) releaseSidebar();
  });
  document.addEventListener("pointerdown", (event) => {
    if (!sidebar.contains(event.target)) {
      setRailMenu(false);
      releaseSidebar();
    }
  });
  document.addEventListener("agora-open-decision", (event) => {
    const detail = event.detail || {};
    if (!detail.roomId) return;
    decisionAnchor = detail;
    openRoom(detail.roomId);
  });
  if(live){window.AgoraApprovals?.init(Api.api, toast);return;}
  // Finish locally posted work after a refresh, including work in a different room.
  for(const r of state.rooms){
    if(!r.members.some(id=>M.people[id].type==="agent"))continue;
    const answered=new Set(r.messages.map(m=>m.replyTo));
    for(const m of r.messages)if(m.author===M.currentUser&&!m.id.startsWith("forma-m")&&!answered.has(m.id))scheduleResponse(r.id,m.id);
  }
}
)();
