(async function bootAgora() {
  "use strict";
  const Api = window.AgoraApi;
  const $ = id => document.getElementById(id);
  const motionPreferenceKey = "agora.reduceMotion";
  let reduceMotion = false;
  try { reduceMotion = localStorage.getItem(motionPreferenceKey) === "1"; } catch {}
  $("app").classList.toggle("reduce-chat-motion", reduceMotion);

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
    history.style.setProperty("--chat-hue", hue);
    history.dataset.pattern = pattern;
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
    "calendar-clock":'<path d="M21 10V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h6M3 10h18M8 2v4m8-4v4"/><circle cx="17" cy="17" r="4"/><path d="M17 15.5V17l1 1"/>'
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
  if (boot.mode === "login") boot = await loginFlow();
  const live = boot.mode === "live";
  if (live) {
    M = Api.createLiveModel(boot.me, { onChange: onLiveChange, onConnection: renderPill, onError: toast });
    try { await M.init(); } catch (error) { toast(error.message || "No pudimos cargar el espacio."); }
  } else {
    M = window.AgoraModel;
  }
  let state = M.load();
  let roomId;
  try { roomId = sessionStorage.getItem("agora.openRoom"); } catch {}
  roomId = M.getRoom(state, roomId)?.id || (live ? (state.rooms.find(r=>r.slug==="forma")||state.rooms[0])?.id : "forma");
  let tab = "chat", historyOpen = false;
  const drafts = new Map(), draftFiles = new Map(), jobs = new Map();
  const current = () => M.getRoom(state, roomId) || state.rooms[0];
  const agentStatus = document.createElement("div");
  agentStatus.setAttribute("role", "status");
  let statusMarkup = "";
  const absenceLines = ["se fue a tomar un café…", "se fue a tomar aire, ya vuelve…"];
  const inferenceFailures = new Set(["llm_no_model", "llm_unavailable", "llm_auth", "llm_provider_quota", "llm_rate_limit", "llm_timeout", "llm_budget"]);

  function renderAgentStatus() {
    const byAgent = new Map();
    const priority = job => job.writing ? 2 : job.absence ? 0 : 1;
    for (const job of jobs.values()) {
      if (job.roomId !== roomId) continue;
      const prior = byAgent.get(job.agentId);
      if (!prior || priority(job) > priority(prior)) byAgent.set(job.agentId, job);
    }
    const lines = [...byAgent.values()].map(job => {
      const name = job.agentId ? M.people[job.agentId].name : "";
      const action = job.absence || (job.writing ? "está escribiendo…" : "está pensando…");
      return `<div class="feedback-line"${job.absence ? ' title="Inferencia no disponible"' : ""}>${icon("sparkles",14)}${esc((name || "El agente") + " " + action)}</div>`;
    }).join("");
    if (statusMarkup !== lines) {
      statusMarkup = lines;
      agentStatus.innerHTML = lines;
    }
    agentStatus.hidden = !lines;
  }

  function trackAgentJob(key, room, agentId, absence, expires = false) {
    const job = { roomId: room, agentId, absence, writing: false };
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
    if(!live){pill.innerHTML='<span class="demo-dot"></span>Demo local';pill.setAttribute("aria-label","Demo local: los cambios se guardan en este navegador");return;}
    const labels={live:"Live",connecting:"Conectando…",reconnecting:"Reconectando…",closed:"Sin conexión"};
    pill.innerHTML=`<span class="demo-dot ${status==="live"?"":"is-"+esc(status)}"></span>${labels[status]||"Live"}`;
    pill.setAttribute("aria-label","Estado de la conexión: "+(labels[status]||"Live"));
  }
  function renderNav() {
    $("room-nav").innerHTML=[["department","Departamentos"],["project","Proyectos"]].map(([type,title])=>`<div class="nav-group"><div class="nav-label">${title}<button data-act="create-${type}" aria-label="Crear ${type==="project"?"proyecto":"departamento"}">${icon("plus",14)}</button></div>${state.rooms.filter(r=>r.kind===type).map(r=>`<button class="room-link${r.id===roomId?" current":""}" data-act="room" data-id="${esc(r.id)}"${r.id===roomId?' aria-current="page"':""}><span>${icon(r.kind==="project"?"hash":r.icon)}</span><span>${esc(r.name)}</span></button>`).join("")}</div>`).join("");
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
  function renderChat(scroll=false) {
    const r=current(), board=$("messages"), previous=board.scrollTop;
    $("composer-region").hidden=tab==="files";
    $("tab-chat").classList.toggle("active",tab==="chat");$("tab-files").classList.toggle("active",tab==="files");
    $("tab-work").classList.toggle("active",tab==="work");$("app").classList.toggle("mobile-work-open",tab==="work");
    for(const [id,name] of [["tab-chat","chat"],["tab-files","files"],["tab-work","work"]])$(id).setAttribute("aria-pressed",String(name===tab));
    if(live&&!r.loaded){board.innerHTML='<p class="empty-area" role="status">Abriendo la sala…</p>';return;}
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
        const role=p.type==="agent"?`<span class="role-badge">${icon("sparkles",10)}${esc(p.role)}</span>`:m.author===M.currentUser?'<span class="you-badge">Vos</span>':"";
        const status=m.failed?'<span class="msg-status is-failed">No se envió</span>':m.pending?'<span class="msg-status">Enviando…</span>':"";
        const shownVersions = new Set();
        const content = [m, ...rest].map(item => {
          const text = item.text ? `<p>${esc(item.text)}</p>` : "";
          const attachment = item.attachment ? fileRow(item) : "";
          if (!item.versionId || shownVersions.has(item.versionId)) return text + attachment;
          shownVersions.add(item.versionId);
          return text + attachment + pieceLink(r.versions.find(v => v.id === item.versionId));
        }).join("");
        return `${separator}<article class="msg${m.pending?" is-pending":""}">${avatar(m.author,35)}<div class="msg-body"><div class="msg-head"><strong>${esc(p.name)}</strong>${role}<time>${esc(m.time)}</time>${status}</div>${content}</div></article>`;
      }).join("") || '<div class="empty-area"><h3>La sala está abierta</h3><p>Escribí el primer mensaje o invitá a alguien a trabajar en la pieza.</p></div>';
      renderAgentStatus();
      board.append(agentStatus);
    }
    board.scrollTop=scroll?board.scrollHeight:previous;
    $("send").disabled=!$("input").value.trim()&&!draftFiles.get(roomId);
  }
  function projectSummary(room, expanded) {
    const { tasks, decisions } = window.AgoraWorkspace.extractMinutes(room.messages || []);
    const count = (items, singular, plural) => `${items.length} ${items.length === 1 ? singular : plural}`;
    const list = (label, items) => `<section><h3>${label}</h3>${items.length ? '<ul>' + items.map(item => `<li>${esc(item.text)}</li>`).join('') + '</ul>' : '<p>Sin registrar</p>'}</section>`;
    return `<details class="artifact-card project-summary"${expanded ? ' open' : ''}>
      <summary><strong>Proyecto vivo</strong><span>${count(tasks, 'tarea', 'tareas')} · ${count(decisions, 'decisión', 'decisiones')}</span></summary>
      <div class="project-summary-content">
        ${room.description ? `<p>${esc(room.description)}</p>` : ''}
        ${list('Tareas', tasks)}${list('Decisiones', decisions)}
        ${room.artifact ? `<section><h3>Entregable principal</h3><p>${esc(room.artifact.name)}</p></section>` : ''}
        <button class="muted-btn" data-act="surface" data-panel="workspace">Abrir proyecto</button>
      </div>
    </details>`;
  }
  function renderWork() {
    const r=current(),v=r.versions[0],body=$("work-body");
    const summary = projectSummary(r, body.querySelector('.project-summary')?.open);
    if(!v){body.innerHTML=summary+`<div class="artifact-card work-empty"><p class="empty-area">${live&&!r.loaded?"Abriendo la mesa de trabajo…":"Todavía no hay una pieza en la mesa. Pedile a un agente que arranque una o subí material al Drive de la sala."}</p></div>`;return;}
    const p=M.people[v.author];
    body.innerHTML=summary+`<article class="artifact-card"><header class="artifact-head"><span class="art-icon">${icon(r.artifact.type==="poster"?"image":"file-text")}</span><h3>${esc(r.artifact.name)}</h3><span class="version-tag">${esc(v.label)}</span><button class="ib" title="Ampliar pieza" aria-label="Ampliar pieza" data-act="expand">${icon("maximize-2",15)}</button></header><div class="art-stage">${poster(r.artifact)}</div><footer class="artifact-actions"><span class="artifact-owner">${avatar(v.author,18)}<span>Actualizado por ${esc(p.name)}</span></span><button class="muted-btn" data-act="edit">${icon("pencil",12)}Editar</button></footer></article><section class="history-section"><header class="history-head"><h3>${icon("history",15)}${historyOpen?"Historial de versiones":"Actividad reciente"}</h3><button data-act="history" aria-expanded="${historyOpen}">${historyOpen?"Cerrar historial":"Ver historial"}</button></header>${historyOpen?`<div class="history-list">${r.versions.map((x,i)=>`<div class="history-row"><span class="version-tag">${esc(x.label)}</span><div><strong>${esc(x.note)}</strong><small>${esc(M.people[x.author].name)} · ${esc(x.time)}</small></div>${i?`<button class="muted-btn" data-act="restore" data-id="${esc(x.id)}">Restaurar</button>`:'<span class="end version-tag">Actual</span>'}</div>`).join("")}</div>`:`<div class="activity"><span class="activity-marker">${icon("check",13)}</span><div><strong>${esc(p.name)}</strong> guardó la versión ${esc(v.label)}<small>${esc(v.note)} · ${esc(v.time)}</small></div></div>`}</section>`;
  }
  function renderDraftFile() {
    const f=draftFiles.get(roomId);
    $("draft-file").innerHTML=f?`<div class="draft-file">${icon("paperclip",14)} ${esc(f.uploading?"Subiendo "+f.name+"…":f.name)}<button class="ib" data-act="clear-attachment" aria-label="Quitar archivo">${icon("x",13)}</button></div>`:"";
  }
  function renderEmpty() {
    $("room-nav").innerHTML='<p class="nav-empty">Todavía no participás en ninguna sala.</p>';
    $("room-title").textContent="Sin salas";$("room-title").title="";
    $("messages").innerHTML='<div class="empty-area"><h3>Tu espacio está listo</h3><p>Creá una sala para empezar a trabajar con personas y agentes.</p></div>';
    $("work-body").innerHTML="";$("composer-region").hidden=true;
  }
  function render() {
    if(!current()){renderEmpty();window.AgoraSurface?.update();return;}
    renderHeader();renderNav();renderChat();renderWork();renderDraftFile();window.AgoraSurface?.update();
  }
  function closePopovers(){$("mention-pop").hidden=true;$("workspace-pop").hidden=true;$("sidebar").querySelector(".workspace").setAttribute("aria-expanded","false");window.AgoraSurface?.closeMenu();}
  async function openRoom(id) {
    if(!M.getRoom(state,id))return;
    drafts.set(roomId,$("input").value);roomId=id;tab="chat";historyOpen=false;
    try{sessionStorage.setItem("agora.openRoom",id);}catch{}
    $("input").value=drafts.get(id)||"";closePopovers();$("app").classList.remove("nav-open");render();
    if(live){
      try{await M.openRoom(id);}catch(error){toast(error.message||"No pudimos abrir la sala.");}
      if(roomId!==id)return;
      render();$("messages").scrollTop=$("messages").scrollHeight;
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
        const absence=absenceLines[key.charCodeAt(key.length-1)%absenceLines.length];
        if(type==="agent.job_started")trackAgentJob(key,id,job.agentId);
        if(type==="agent.job_progress"){
          if(payload.retrying && inferenceUnavailable)trackAgentJob(key,id,job.agentId,absence);
          else if(!payload.retrying){
            if(!jobs.has(key))trackAgentJob(key,id,job.agentId);
            const tracked=jobs.get(key);
            tracked.writing=job.progress?.message==="Escribiendo";
          }
        }
        if(type==="agent.job_finished"||type==="agent.job_failed")jobs.delete(key);
        if(type==="agent.job_failed"&&inferenceUnavailable)trackAgentJob(key,id,job.agentId,absence,true);
      }
      if(type==="agent.job_failed"&&!inferenceUnavailable)toast(payload.error?.message||"Un agente no pudo terminar su tarea.");
    }
    if(type==="tool.approval_requested")toast("Un agente pide aprobación para usar una herramienta. Abrí Workflows o Tools para revisarlo.");
    if(type.startsWith("workflow.")||type==="room.member_removed")window.AgoraApprovals?.refresh();
    window.AgoraSurface?.notify(id,event);
    if(!current()){render();return;}
    if(!M.getRoom(state,roomId)){roomId=state.rooms[0]?.id;render();return;}
    if(id!==roomId){renderNav();return;}
    const board=$("messages"),nearBottom=board.scrollHeight-board.scrollTop-board.clientHeight<120;
    renderHeader();renderChat(nearBottom&&(type==="message.created"||type==="message.sent"||type==="snapshot"||type.startsWith("agent.job_")));renderWork();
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
    const file=event.target.files[0],original=roomId;event.target.value="";if(!file)return;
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
  $("app").addEventListener("click",e=>{
    const button=e.target.closest("[data-act]");if(!button){closePopovers();return;}
    const a=button.dataset.act,id=button.dataset.id,r=current();
    if(!["mention","workspace","insert-mention","room-menu"].includes(a))closePopovers();
    if(!r&&!["menu","create","create-project","create-department","profile","about","workspace","search","admin","motion"].includes(a))return;
    switch(a){
      case "room":openRoom(id);break;
      case "menu":$("app").classList.toggle("nav-open");break;
      case "workspace":{
        const pop=$("workspace-pop");pop.hidden=!pop.hidden;button.setAttribute("aria-expanded",String(!pop.hidden));
        pop.innerHTML=`<div>${state.rooms.length} salas en este espacio</div><button data-act="create">Crear una sala</button><button data-act="motion" aria-pressed="${reduceMotion}">Reducir movimiento</button>${live && M.me.orgRole==="admin" ? '<button data-act="admin">Administración</button>' : ""}`;break;
      }
      case "motion":
        reduceMotion=!reduceMotion;
        $("app").classList.toggle("reduce-chat-motion",reduceMotion);
        try { localStorage.setItem(motionPreferenceKey,reduceMotion?"1":"0"); } catch {}
        toast(reduceMotion ? "Fondo estático activado" : "Movimiento del fondo según tu sistema");
        break;
      case "admin":if(live && M.me.orgRole==="admin")window.openAgoraAdmin();break;
      case "profile":dialog(live?"account":"members");break;
      case "search":case "members":case "about":case "expand":case "edit":case "create":dialog(a);break;
      case "create-project":case "create-department":dialog("create");$("dialog").querySelector(`input[name="kind"][value="${a.slice(7)}"]`).checked=true;break;
      case "chat":case "files":case "work":setTab(a);break;
      case "history":historyOpen=!historyOpen;renderWork();if(historyOpen)$("work-body").querySelector(".history-section").scrollIntoView({block:"nearest"});break;
      case "piece":showPiece(r.versions.find(v=>v.id===id));break;
      case "restore":Promise.resolve(M.restore(state,roomId,id)).then(v=>{render();toast(v?"Versión restaurada como "+v.label:"Esta versión ya está activa");}).catch(error=>{render();toast(error.message);});break;
      case "send":send();break;
      case "attach":$("file-input").click();break;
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
        closePopovers();input.focus();$("send").disabled=false;break;
      }
    }
  });
  $("input").addEventListener("input",e=>{$("send").disabled=!e.target.value.trim()&&!draftFiles.get(roomId);});
  $("input").addEventListener("keydown",e=>{if(e.key==="Enter"&&!e.shiftKey&&!e.isComposing){e.preventDefault();send();}});
  $("file-input").addEventListener("change",attach);
  document.addEventListener("keydown",e=>{
    if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==="k"){e.preventDefault();dialog("search");}
    if(e.key==="Escape"){closePopovers();$("app").classList.remove("nav-open");}
  });
  window.addEventListener("resize",()=>{if(window.innerWidth>760&&tab==="work")setTab("chat");});
  if(!live)window.addEventListener("storage",e=>{if(e.key!==M.storageKey)return;state=M.load();if(!M.getRoom(state,roomId))roomId=state.rooms[0].id;render();});
  document.querySelectorAll("[data-icon]").forEach(node=>{node.innerHTML=icon(node.dataset.icon,node.dataset.icon==="arrow-up"?18:16);});
  $("profile-avatar").innerHTML=avatar(M.currentUser,32);
  if(live){
    const me=M.me,profile=$("sidebar").querySelector(".profile");
    profile.querySelector("strong").textContent=me.name;profile.querySelector("small").textContent=me.orgRole==="admin"?"Administrador":(me.title||"Miembro");
    if(M.space?.name)$("sidebar").querySelector(".workspace strong").textContent=M.space.name;
    document.body.classList.add("is-live");
  }
  renderPill();
  $("input").maxLength=12000;
  window.AgoraSurface?.init({live,M,api:Api,current:()=>M.getRoom(state,roomId),icon,avatar,esc,toast,openFile:openRemote,openLocalFile:attachment=>window.AgoraMedia.open(attachment,toast)});
  render();
  if(live){window.AgoraApprovals?.init(Api.api, toast);if(roomId)openRoom(roomId);return;}
  // Finish locally posted work after a refresh, including work in a different room.
  for(const r of state.rooms){
    if(!r.members.some(id=>M.people[id].type==="agent"))continue;
    const answered=new Set(r.messages.map(m=>m.replyTo));
    for(const m of r.messages)if(m.author===M.currentUser&&!m.id.startsWith("forma-m")&&!answered.has(m.id))scheduleResponse(r.id,m.id);
  }
})();
