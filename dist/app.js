(function bootAgora() {
  "use strict";
  const M = window.AgoraModel;
  let state = M.load();
  let roomId;
  try { roomId = sessionStorage.getItem("agora.openRoom"); } catch {}
  roomId = M.getRoom(state, roomId)?.id || "forma";
  let tab = "chat", historyOpen = false, toastTimer;
  const drafts = new Map(), draftFiles = new Map(), jobs = new Map();
  const $ = id => document.getElementById(id);
  const current = () => M.getRoom(state, roomId) || state.rooms[0];
  const esc = value => String(value ?? "").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  const icons = {
    "layers-3":'<path d="m12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5M3 16l9 5 9-5"/>',
    "panels-top-left":'<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M9 9v11"/>',
    "panel-left":'<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>',
    "chevrons-up-down":'<path d="m8 9 4-4 4 4m-8 6 4 4 4-4"/>',
    "chevron-down":'<path d="m6 9 6 6 6-6"/>',"chevron-right":'<path d="m9 6 6 6-6 6"/>',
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
    "download":'<path d="M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5"/>'
  };
  icons.layers = icons["layers-3"]; icons["user-plus"]=icons["user-round-plus"];icons["layout-panel-left"]=icons["panel-left"];
  function icon(name,size=16) {
    return `<svg aria-hidden="true" focusable="false" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">${icons[name] || icons.folder}</svg>`;
  }
  function glyph(id) {
    if(id==="clara") return '<svg viewBox="0 0 32 32" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.4">'+Array.from({length:8},(_,i)=>`<path d="M16 3c3.7 2.8 3.3 8.4 0 13-3.3-4.6-3.7-10.2 0-13z" transform="rotate(${45*i} 16 16)"/>`).join("")+'</svg>';
    if(id==="nico") return '<svg viewBox="0 0 32 32" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2"><ellipse cx="16" cy="16" rx="13" ry="5.3" transform="rotate(-48 16 16)"/><ellipse cx="16" cy="16" rx="13" ry="5.3" transform="rotate(12 16 16)"/><ellipse cx="16" cy="16" rx="13" ry="5.3" transform="rotate(72 16 16)"/></svg>';
    return icon("sparkles",18);
  }
  function avatar(id,size=34) {
    const p=M.people[id]||M.people.seba;
    const inner=id==="seba"?'<img src="assets/seba.webp" alt="">':p.type==="agent"?glyph(id):esc(p.initials);
    return `<span class="avatar" title="${esc(p.name)}" style="width:${size}px;height:${size}px;--av-color:${p.color};--av-ink:var(--ink-${id},var(--ink));font-size:${Math.round(size*.38)}px">${inner}</span>`;
  }
  function poster(art) {
    const color=/^#[a-f\d]{6}$/i.test(art.color)?art.color:M.palette.azul;
    const channel=[1,3,5].map(n=>parseInt(color.slice(n,n+2),16)/255).map(x=>x<=.04045?x/12.92:((x+.055)/1.055)**2.4);
    const ink=(channel[0]*.2126+channel[1]*.7152+channel[2]*.0722)>.37?"var(--art-dark)":"var(--art-light)";
    if(art.type!=="poster")return `<article class="document-art" style="--poster-accent:${color}">${icon("file-text",21)}<h3>${esc(art.headline)}</h3><p>${esc(art.subtitle)}</p><ul>${art.points.map(p=>`<li>${esc(p)}</li>`).join("")}</ul></article>`;
    const star=Array.from({length:32},(_,i)=>{const r=i%2?5.8:12,a=i*Math.PI/16;return (12+r*Math.cos(a)).toFixed(1)+","+(12+r*Math.sin(a)).toFixed(1);}).join(" ");
    return `<div class="poster" style="--poster-accent:${color};--poster-on:${ink}" role="img" aria-label="${esc(art.headline)}. ${esc(art.subtitle)} Silla escultórica de acero cromado."><img class="poster-photo" src="assets/forma-chair.webp" alt=""><div class="poster-top"><span>ESTUDIO DE DISEÑO</span><span>COLECCIÓN N° 01</span></div><div class="poster-word${art.headline==="forma."?"":" custom"}">${esc(art.headline)}</div><svg class="print-star" viewBox="0 0 24 24" aria-hidden="true"><polygon points="${star}" fill="currentColor"/></svg><div class="poster-bottom"><span>${esc(art.subtitle)}</span><span class="barcode" aria-hidden="true"></span></div></div>`;
  }
  function toast(message) {
    clearTimeout(toastTimer);$("toast").textContent=M.lastSaveSucceeded===false?message+" · Cambios solo en esta sesión":message;
    toastTimer=setTimeout(()=>$("toast").textContent="",3700);
  }
  function dialog(mode,room=current()) {
    closePopovers();window.AgoraDialogs.open(mode,{M,state,room,onRoom:openRoom,onChange:render,toast,icon,avatar,poster});
  }
  function renderNav() {
    $("room-nav").innerHTML=[["department","Departamentos"],["project","Proyectos"]].map(([type,title])=>`<div class="nav-group"><div class="nav-label">${title}<button data-act="create-${type}" aria-label="Crear ${type==="project"?"proyecto":"departamento"}">${icon("plus",14)}</button></div>${state.rooms.filter(r=>r.kind===type).map(r=>`<button class="room-link${r.id===roomId?" current":""}" data-act="room" data-id="${esc(r.id)}"${r.id===roomId?' aria-current="page"':""}><span>${icon(r.kind==="project"?"hash":r.icon)}</span><span>${esc(r.name)}</span></button>`).join("")}</div>`).join("");
  }
  function renderHeader() {
    const r=current(),kind=r.kind==="project"?"Proyecto":"Departamento";
    $("crumb-name").textContent=r.name;$("crumb-kind").textContent=kind+"s";$("room-type").textContent=kind;
    $("room-title").textContent=r.name;$("room-description").textContent=r.description;
    $("room-emblem").innerHTML=r.id==="forma"?glyph("clara"):icon(r.icon,30);
    document.title=r.name+" — Ágora";
    $("team-stack").innerHTML=r.members.slice(0,3).map(id=>avatar(id,32)).join("")+(r.members.length>3?`<span class="avatar" style="width:32px;height:32px"><span class="more-count">+${r.members.length-3}</span></span>`:"");
  }
  function pieceLink(version) {
    if(!version)return "";
    return `<button class="piece-link" data-act="piece" data-id="${esc(version.id)}"><span class="file-icon">${icon(version.artifact.type==="poster"?"image":"file-text",19)}</span><span class="file-info"><strong>${esc(version.artifact.name)}</strong><small>${esc(version.label)} · ${version.artifact.type==="poster"?"Diseño gráfico":"Documento"}</small></span><span class="end">${icon("arrow-up-right",14)}</span></button>`;
  }
  function fileRow(message) {
    const f=message.attachment;
    return `<button class="file-row" data-act="open-file" data-id="${esc(message.id)}"><span class="file-icon">${icon(f.type.startsWith("image/")?"image":"paperclip",17)}</span><span class="file-info"><strong>${esc(f.name)}</strong><small>${Math.max(1,Math.round(f.size/1024))} KB · ${esc(M.people[message.author].name)}</small></span><span class="end">${icon("arrow-up-right",14)}</span></button>`;
  }
  function renderChat(scroll=false) {
    const r=current(), board=$("messages"), previous=board.scrollTop;
    $("composer-region").hidden=tab==="files";
    $("tab-chat").classList.toggle("active",tab==="chat");$("tab-files").classList.toggle("active",tab==="files");
    $("tab-work").classList.toggle("active",tab==="work");$("app").classList.toggle("mobile-work-open",tab==="work");
    for(const [id,name] of [["tab-chat","chat"],["tab-files","files"],["tab-work","work"]])$(id).setAttribute("aria-pressed",String(name===tab));
    if(tab==="files"){
      board.innerHTML=`<h3 class="files-header">Pieza de la sala</h3>${pieceLink(r.versions[0])}<h3 class="files-header attachment-title">Archivos compartidos</h3>${r.messages.filter(m=>m.attachment).map(fileRow).join("")||'<p class="empty-area">Los archivos que adjuntes al chat aparecerán acá.</p>'}`;
    }else{
      let lastDate="";
      board.innerHTML=r.messages.map(m=>{
        const p=M.people[m.author],d=new Date(m.createdAt),today=new Date();
        const date=d.toLocaleDateString("es-AR",{day:"numeric",month:"long"}),separator=date!==lastDate?`<div class="day">${d.toDateString()===today.toDateString()?"Hoy":esc(date)}</div>`:"";lastDate=date;
        const role=p.type==="agent"?`<span class="role-badge">${icon("sparkles",10)}${esc(p.role)}</span>`:m.author===M.currentUser?'<span class="you-badge">Vos</span>':"";
        return `${separator}<article class="msg">${avatar(m.author,35)}<div class="msg-body"><div class="msg-head"><strong>${esc(p.name)}</strong>${role}<time>${esc(m.time)}</time></div>${m.text?`<p>${esc(m.text)}</p>`:""}${m.attachment?fileRow(m):""}${pieceLink(r.versions.find(v=>v.id===m.versionId))}</div></article>`;
      }).join("") || '<div class="empty-area"><h3>La sala está abierta</h3><p>Escribí el primer mensaje o invitá a alguien a trabajar en la pieza.</p></div>';
      if([...jobs.values()].some(id=>id===r.id))board.insertAdjacentHTML("beforeend",`<div class="feedback-line" role="status">${icon("sparkles",14)}Un agente está preparando una respuesta…</div>`);
    }
    board.scrollTop=scroll?board.scrollHeight:previous;
    $("send").disabled=!$("input").value.trim()&&!draftFiles.get(roomId);
  }
  function renderWork() {
    const r=current(),v=r.versions[0],p=M.people[v.author],body=$("work-body");
    body.innerHTML=`<article class="artifact-card"><header class="artifact-head"><span class="art-icon">${icon(r.artifact.type==="poster"?"image":"file-text")}</span><h3>${esc(r.artifact.name)}</h3><span class="version-tag">${esc(v.label)}</span><button class="ib" title="Ampliar pieza" aria-label="Ampliar pieza" data-act="expand">${icon("maximize-2",15)}</button></header><div class="art-stage">${poster(r.artifact)}</div><footer class="artifact-actions"><span class="artifact-owner">${avatar(v.author,18)}<span>Actualizado por ${esc(p.name)}</span></span><button class="muted-btn" data-act="edit">${icon("pencil",12)}Editar</button></footer></article><section class="history-section"><header class="history-head"><h3>${icon("history",15)}${historyOpen?"Historial de versiones":"Actividad reciente"}</h3><button data-act="history" aria-expanded="${historyOpen}">${historyOpen?"Cerrar historial":"Ver historial"}</button></header>${historyOpen?`<div class="history-list">${r.versions.map((x,i)=>`<div class="history-row"><span class="version-tag">${esc(x.label)}</span><div><strong>${esc(x.note)}</strong><small>${esc(M.people[x.author].name)} · ${esc(x.time)}</small></div>${i?`<button class="muted-btn" data-act="restore" data-id="${esc(x.id)}">Restaurar</button>`:'<span class="end version-tag">Actual</span>'}</div>`).join("")}</div>`:`<div class="activity"><span class="activity-marker">${icon("check",13)}</span><div><strong>${esc(p.name)}</strong> guardó la versión ${esc(v.label)}<small>${esc(v.note)} · ${esc(v.time)}</small></div></div>`}</section>`;
  }
  function renderDraftFile() {
    const f=draftFiles.get(roomId);
    $("draft-file").innerHTML=f?`<div class="draft-file">${icon("paperclip",14)} ${esc(f.name)}<button class="ib" data-act="clear-attachment" aria-label="Quitar archivo">${icon("x",13)}</button></div>`:"";
  }
  function render() {renderHeader();renderNav();renderChat();renderWork();renderDraftFile();}
  function closePopovers(){$("mention-pop").hidden=true;$("workspace-pop").hidden=true;$("sidebar").querySelector(".workspace").setAttribute("aria-expanded","false");}
  function openRoom(id) {
    if(!M.getRoom(state,id))return;
    drafts.set(roomId,$("input").value);roomId=id;tab="chat";historyOpen=false;
    try{sessionStorage.setItem("agora.openRoom",id);}catch{}
    $("input").value=drafts.get(id)||"";closePopovers();$("app").classList.remove("nav-open");render();
    $("messages").scrollTop=current().messages.some(m=>m.replyTo)?$("messages").scrollHeight:0;
    $("work-body").scrollTop=0;
  }
  function scheduleResponse(id,messageId,delay=450) {
    if(jobs.has(messageId))return;
    jobs.set(messageId,id);
    setTimeout(()=>{
      try {M.respond(state,id,messageId);} finally {jobs.delete(messageId);}
      if(roomId===id){renderChat(true);renderWork();if(M.lastSaveSucceeded===false)toast("Almacenamiento lleno");}
    },delay);
  }
  function send() {
    const r=current(),text=$("input").value,file=draftFiles.get(roomId);
    const message=M.post(state,roomId,text,file);
    if(!message)return;
    $("input").value="";drafts.delete(roomId);draftFiles.delete(roomId);closePopovers();renderDraftFile();
    if(r.members.some(id=>M.people[id].type==="agent"))scheduleResponse(roomId,message.id);
    if(M.lastSaveSucceeded===false)toast("Almacenamiento lleno");
    renderChat(true);$("input").focus();
  }
  async function attach(event) {
    const file=event.target.files[0],original=roomId;event.target.value="";if(!file)return;
    try{const attachment=await window.AgoraMedia.prepare(file);draftFiles.set(original,attachment);
      if(original===roomId){renderDraftFile();$("send").disabled=false;$("input").focus();}
    }catch(error){toast(error.message||"No se pudo adjuntar el archivo.");}
  }
  function showPiece(version) {
    if(!version)return;
    dialog("expand",{...current(),artifact:version.artifact,name:current().name+" · "+version.label});
  }
  function setTab(value) {tab=value;closePopovers();renderChat();if(value!=="work")$("messages").scrollTop=0;}
  $("app").addEventListener("click",e=>{
    const button=e.target.closest("[data-act]");if(!button){closePopovers();return;}
    const a=button.dataset.act,id=button.dataset.id,r=current();
    if(!["mention","workspace","insert-mention"].includes(a))closePopovers();
    switch(a){
      case "room":openRoom(id);break;
      case "menu":$("app").classList.toggle("nav-open");break;
      case "workspace":{
        const pop=$("workspace-pop");pop.hidden=!pop.hidden;button.setAttribute("aria-expanded",String(!pop.hidden));
        pop.innerHTML=`<div>${state.rooms.length} salas en este espacio</div><button data-act="create">Crear una sala</button>`;break;
      }
      case "profile":dialog("members");break;
      case "search":case "members":case "about":case "expand":case "edit":case "create":dialog(a);break;
      case "create-project":case "create-department":dialog("create");$("dialog").querySelector(`input[name="kind"][value="${a.slice(7)}"]`).checked=true;break;
      case "chat":case "files":case "work":setTab(a);break;
      case "history":historyOpen=!historyOpen;renderWork();if(historyOpen)$("work-body").querySelector(".history-section").scrollIntoView({block:"nearest"});break;
      case "piece":showPiece(r.versions.find(v=>v.id===id));break;
      case "restore":{const v=M.restore(state,roomId,id);render();toast(v?"Versión restaurada como "+v.label:"Esta versión ya está activa");break;}
      case "send":send();break;
      case "attach":$("file-input").click();break;
      case "clear-attachment":draftFiles.delete(roomId);renderDraftFile();renderChat();break;
      case "open-file":{const m=r.messages.find(m=>m.id===id);if(m?.attachment)window.AgoraMedia.open(m.attachment,toast);break;}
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
  window.addEventListener("storage",e=>{if(e.key!==M.storageKey)return;state=M.load();if(!M.getRoom(state,roomId))roomId=state.rooms[0].id;render();});
  document.querySelectorAll("[data-icon]").forEach(node=>{node.innerHTML=icon(node.dataset.icon,node.dataset.icon==="arrow-up"?18:16);});
  $("profile-avatar").innerHTML=avatar("seba",32);
  $("input").maxLength=12000;
  render();
  // Finish locally posted work after a refresh, including work in a different room.
  for(const r of state.rooms){
    if(!r.members.some(id=>M.people[id].type==="agent"))continue;
    const answered=new Set(r.messages.map(m=>m.replyTo));
    for(const m of r.messages)if(m.author===M.currentUser&&!m.id.startsWith("forma-m")&&!answered.has(m.id))scheduleResponse(r.id,m.id);
  }
})();
