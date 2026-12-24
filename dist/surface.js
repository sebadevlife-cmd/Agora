(function () {
  'use strict';

  // Menú por sala de la barra superior y sus paneles. En modo offline cada panel explica
  // qué necesita; contra la API consume soul/drive/meet y el contrato del runtime.
  const items = [
    ['soul', 'nav.soul', 'heart', 'nav.soul.detail'],
    ['meet', 'nav.meet', 'video', 'nav.meet.detail'],
    ['workflows', 'nav.workflows', 'workflow', 'nav.workflows.detail'],
    ['tools', 'nav.tools', 'wrench', 'nav.tools.detail'],
    ['agents', 'nav.agents', 'bot', 'nav.agents.detail'],
    ['drive', 'nav.drive', 'hard-drive', 'nav.drive.detail'],
    ['whatsapp', 'nav.whatsapp', 'messages-square', 'nav.whatsapp.detail'],
    ['ghl', 'GHL', 'users', 'Contactos comerciales'],
    ['aws', 'AWS', 'cloud', 'Devoluciones sobre simulaciones'],
    ['workspace', 'nav.project', 'folder', 'nav.project.detail']
  ];
  const tx = (key) => window.AgoraI18n?.text(key) || key;
  const titles = Object.fromEntries(items.map(([id, label, glyph, detail]) => [id, { label, glyph, detail }]));
  const riskLabels = { read: 'risk.read', write: 'risk.write', external: 'risk.external', publish: 'risk.publish' };
  const riskHelp = {
    read: 'risk.read.help',
    write: 'risk.write.help',
    external: 'risk.external.help',
    publish: 'risk.publish.help'
  };
  const statusLabels = {
    pending: 'Pendiente', queued: 'En cola', running: 'En curso', in_progress: 'En curso', waiting: 'Esperando', waiting_approval: 'Espera aprobación',
    awaiting_approval: 'Espera aprobación', pending_approval: 'Espera aprobación', approved: 'Aprobado', completed: 'Completado', succeeded: 'Completado',
    done: 'Completado', failed: 'Falló', rejected: 'Rechazado', cancelled: 'Cancelado', canceled: 'Cancelado', skipped: 'Omitido'
  };
  const finished = new Set(['completed', 'succeeded', 'done', 'failed', 'rejected', 'cancelled', 'canceled']);
  const kindLabels = { agent_task: 'Agente', tool_call: 'Herramienta', human_approval: 'Aprobación', condition: 'Condición', wait: 'Espera', parallel: 'En paralelo' };
  const needsDecision = (step) => step.status === 'waiting' && (step.type === 'human_approval' || (step.type === 'tool_call' && step.approvalId));

  let ctx = null;
  let waWatch = 0;
  let drawer = null;
  let panel = null;
  let panelRoom = null;
  let trigger = null;
  let view = {};
  let seq = 0;

  const esc = (value) => ctx.esc(value);
  const icon = (name, size) => ctx.icon(name, size);
  const room = () => ctx.current();
  const $body = () => drawer.querySelector('.sf-body');
  const canEditRoom = () => ['owner', 'editor'].includes(room()?.myRole);
  const fmtDate = (iso) => iso ? new Date(iso).toLocaleString('es-AR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
  const fmtSize = (size) => size < 1024 ? size + ' B' : size < 1048576 ? Math.round(size / 1024) + ' KB' : (size / 1048576).toLocaleString('es-AR', { maximumFractionDigits: 1 }) + ' MB';
  const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now() + '-' + Math.random());
  const lines = (text) => String(text || '').split('\n').map((line) => line.trim()).filter(Boolean);
  const person = (id) => ctx.M.people[id] || { name: 'Participante' };

  // --- Menú -----------------------------------------------------------------------

  const local = (es, en) => window.AgoraI18n?.locale === 'en' ? en : es;
  function menuText(key) {
    if (key === 'nav.meet') return 'Meet';
    if (key === 'nav.drive') return 'Drive';
    if (key === 'nav.project') return local('Proyectos', 'Projects');
    if (key === 'nav.project.detail') return local('Tareas, actas, entregables y estado de desarrollo', 'Tasks, minutes, deliverables and development status');
    return tx(key);
  }

  function renderMenu() {
    const nav = document.getElementById('room-menu');
    const signature = JSON.stringify([window.AgoraI18n?.locale, ...items.flatMap(([, key,, detail]) => [menuText(key), menuText(detail)])]);
    if (renderMenu.signature === signature) return;
    renderMenu.signature = signature;
    nav.innerHTML = `<div class="rm-list">${items.map(([id, label, glyph, detail]) => `<button type="button" class="rm-item" data-act="surface" data-panel="${id}" aria-haspopup="dialog" aria-expanded="false" title="${esc(menuText(detail))}"><span class="rm-icon">${icon(glyph, 15)}</span><span class="rm-label">${esc(menuText(label))}</span></button>`).join('')}</div>
      <button type="button" class="rm-toggle" data-act="room-menu" aria-haspopup="menu" aria-expanded="false" aria-controls="room-menu-pop">${icon('menu', 15)}<span>${local('Sala', 'Room')}</span></button>
      <div class="rm-pop" id="room-menu-pop" role="menu" aria-label="Herramientas de la sala" hidden>${items.map(([id, label, glyph, detail]) => `<button type="button" role="menuitem" tabindex="-1" data-act="surface" data-panel="${id}"><span class="rm-icon">${icon(glyph, 16)}</span><span><strong>${esc(menuText(label))}</strong><small>${esc(menuText(detail))}</small></span></button>`).join('')}</div>${hintMarkup(local('Herramientas de la sala', 'Room tools'), items.map(([, key,, detail]) => [menuText(key), menuText(detail)]))}`;
  }

  function wireMenu() {
    const nav = document.getElementById('room-menu');
    nav.addEventListener('click', (event) => {
      if (event.target.closest('.rm-toggle')) toggleMenu();
    });
    nav.addEventListener('keydown', (event) => {
      const pop = nav.querySelector('.rm-pop');
      const entries = [...pop.querySelectorAll('[role=menuitem]')];
      if (event.target.closest('.rm-toggle') && ['ArrowDown', 'Enter', ' '].includes(event.key) && pop.hidden) {
        event.preventDefault(); toggleMenu(true); return;
      }
      if (pop.hidden || !entries.includes(event.target)) return;
      const index = entries.indexOf(event.target);
      if (event.key === 'ArrowDown') { event.preventDefault(); entries[(index + 1) % entries.length].focus(); }
      if (event.key === 'ArrowUp') { event.preventDefault(); entries[(index - 1 + entries.length) % entries.length].focus(); }
      if (event.key === 'Home') { event.preventDefault(); entries[0].focus(); }
      if (event.key === 'End') { event.preventDefault(); entries.at(-1).focus(); }
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeMenu(true); }
      if (event.key === 'Tab') closeMenu();
    });
  }

  function toggleMenu(focusFirst) {
    const nav = document.getElementById('room-menu');
    const pop = nav.querySelector('.rm-pop');
    const open = pop.hidden;
    pop.hidden = !open;
    nav.querySelector('.rm-toggle').setAttribute('aria-expanded', String(open));
    if (open && (focusFirst || document.activeElement === nav.querySelector('.rm-toggle'))) pop.querySelector('[role=menuitem]').focus();
  }

  function closeMenu(returnFocus) {
    const nav = document.getElementById('room-menu');
    const pop = nav?.querySelector('.rm-pop');
    if (!pop || pop.hidden) return;
    pop.hidden = true;
    nav.querySelector('.rm-toggle').setAttribute('aria-expanded', 'false');
    if (returnFocus) nav.querySelector('.rm-toggle').focus();
  }

  // --- Cajón ----------------------------------------------------------------------

  function open(name, source, initialView = {}) {
    if (!titles[name] || !room()) return;
    const isMobileItem = source?.getAttribute('role') === 'menuitem';
    trigger = isMobileItem ? document.querySelector('.rm-toggle') : source || document.querySelector(`.rm-item[data-panel="${name}"]`);
    document.querySelectorAll('.rm-item').forEach((button) => button.setAttribute('aria-expanded', String(button.dataset.panel === name)));
    panel = name;
    panelRoom = room().id;
    view = initialView;
    const { label, glyph } = titles[name];
    const heading = menuText(label);
    drawer.dataset.panel = name;
    drawer.innerHTML = `<div class="sf-shell"><header class="sf-head"><span class="sf-head-icon">${icon(glyph, 18)}</span><div><h2 id="sf-heading" tabindex="-1">${esc(heading)}</h2><p>${esc(room().name)}</p></div><button type="button" class="sf-close" data-sf="close" aria-label="${esc(tx('dialog.close'))} ${esc(heading)}">${icon('x', 18)}</button></header><div class="sf-body" aria-busy="true"></div></div>`;
    if (!drawer.open) drawer.showModal();
    drawer.querySelector('#sf-heading').focus({ preventScroll: true });
    load();
    armWhatsappWatch();
  }

  function close() {
    if (drawer.open) drawer.close();
  }

  function onClosed() {
    clearInterval(waWatch);
    waWatch = 0;
    document.querySelectorAll('.rm-item').forEach((button) => button.setAttribute('aria-expanded', 'false'));
    panel = null;
    view = {};
    seq += 1;
    const target = trigger && trigger.offsetParent !== null ? trigger : document.querySelector('.rm-toggle');
    target?.focus({ preventScroll: true });
  }

  async function load() {
    const token = ++seq;
    const body = $body();
    body.setAttribute('aria-busy', 'true');
    if (!body.innerHTML) body.innerHTML = '<p class="sf-loading" role="status">Cargando…</p>';
    try {
      await renderers[panel](body, () => token === seq && drawer.open);
    } catch (error) {
      if (token === seq) body.innerHTML = errorBox(error);
    } finally {
      if (token === seq) body.setAttribute('aria-busy', 'false');
    }
  }

  function focusView() {
    const target = $body().querySelector('[data-focus]');
    if (target) { target.setAttribute('tabindex', '-1'); target.focus({ preventScroll: true }); }
  }

  function notice(title, text, glyph = 'circle-help') {
    return `<div class="sf-notice">${icon(glyph, 20)}<div><h3>${esc(title)}</h3><p>${esc(text)}</p></div></div>`;
  }

  const offlineText = 'Esta función necesita el servidor de Ágora. Iniciá npm run dev en la carpeta server y abrí http://127.0.0.1:4300 para usarla con tu equipo.';

  function errorBox(error) {
    if (error?.unavailable) return notice('No disponible todavía', 'El servidor todavía no expone esta función. Cuando el runtime de agentes esté activo, vas a poder usarla desde acá.', 'clock');
    if (error?.status === 403) return notice('Sin permiso', error.message || 'No tenés permiso para ver esto en la sala.', 'shield');
    return notice('No pudimos cargar esto', error?.message || 'Probá de nuevo en un momento.', 'refresh') + '<div class="sf-actions"><button type="button" class="sf-btn" data-sf="reload">Reintentar</button></div>';
  }

  async function guarded(button, action) {
    if (button) button.disabled = true;
    try { return await action(); }
    catch (error) { ctx.toast(error.message || 'No se pudo completar la acción.'); return undefined; }
    finally { if (button && button.isConnected) button.disabled = false; }
  }

  // --- Soul ------------------------------------------------------------------------

  function prose(markdown) {
    const blocks = String(markdown || '').split(/\n{2,}/).map((block) => block.trim()).filter(Boolean);
    return blocks.map((block) => {
      if (/^#{1,6}\s/.test(block)) return `<h4>${esc(block.replace(/^#{1,6}\s*/, ''))}</h4>`;
      const rows = block.split('\n');
      if (rows.every((row) => /^\s*[-*]\s/.test(row))) return `<ul>${rows.map((row) => `<li>${esc(row.replace(/^\s*[-*]\s*/, ''))}</li>`).join('')}</ul>`;
      return `<p>${esc(block).replace(/\n/g, '<br>')}</p>`;
    }).join('');
  }

  const listBlock = (title, values, ordered) => values?.length
    ? `<section class="sf-section"><h3>${esc(title)}</h3><${ordered ? 'ol' : 'ul'} class="sf-list">${values.map((value) => `<li>${esc(value)}</li>`).join('')}</${ordered ? 'ol' : 'ul'}></section>` : '';

  function soulView(soul) {
    const f = soul.fields || {};
    const r = room();
    const badge = soul.source === 'room' ? `Propio de la sala · v${soul.version}` : soul.source === 'org' ? 'Heredado de la organización' : 'Sin manifiesto';
    const empty = soul.source === 'empty';
    return `<div class="sf-meta"><span class="sf-badge${soul.source === 'room' ? ' is-own' : ''}">${esc(badge)}</span>${soul.updatedAt ? `<small>Actualizado por ${esc(soul.updatedBy?.name || 'el equipo')} · ${esc(fmtDate(soul.updatedAt))}</small>` : ''}</div>
      ${empty ? notice('Esta sala todavía no tiene Soul', 'Escribí el propósito, los principios y la forma de trabajar del equipo. Los agentes lo usan como contexto en cada respuesta.', 'heart') : ''}
      ${f.purpose ? `<section class="sf-section sf-purpose" data-focus><h3>Propósito</h3><p>${esc(f.purpose)}</p></section>` : ''}
      ${listBlock('Principios', f.principles, true)}
      ${f.rituals?.length ? `<section class="sf-section"><h3>Rituales</h3><ul class="sf-rituals">${f.rituals.map((ritual) => `<li><div><strong>${esc(ritual.name)}</strong>${ritual.cadence ? `<span class="sf-chip">${icon('clock', 12)}${esc(ritual.cadence)}</span>` : ''}</div>${ritual.description ? `<p>${esc(ritual.description)}</p>` : ''}</li>`).join('')}</ul></section>` : ''}
      ${f.qualityBar?.length ? `<section class="sf-section"><h3>Definición de terminado</h3><ul class="sf-checklist">${f.qualityBar.map((value) => `<li>${icon('check', 13)}<span>${esc(value)}</span></li>`).join('')}</ul></section>` : ''}
      ${f.voice ? `<section class="sf-section"><h3>Tono y voz</h3><p>${esc(f.voice)}</p></section>` : ''}
      ${listBlock('Cómo decidimos', f.decisionRules)}
      ${soul.markdown ? `<section class="sf-section"><h3>Manifiesto</h3><div class="sf-prose">${prose(soul.markdown)}</div></section>` : ''}
      <div class="sf-actions sf-sticky">${canEditRoom() ? `<button type="button" class="sf-btn sf-primary" data-sf="soul-edit">${icon('pencil', 14)}${empty || soul.source === 'org' ? 'Escribir el Soul de la sala' : 'Editar'}</button>` : ''}<button type="button" class="sf-btn" data-sf="soul-history" aria-expanded="${Boolean(view.versions)}">${icon('history', 14)}Historial</button>${r.myRole === 'owner' && soul.source === 'room' ? `<button type="button" class="sf-btn sf-quiet" data-sf="soul-reset">Volver a heredar</button>` : ''}</div>
      ${view.versions ? `<section class="sf-section"><h3>Versiones</h3>${view.versions.length ? `<ol class="sf-versions">${view.versions.map((v) => `<li><span class="version-tag">v${v.version}</span><div><strong>${esc(v.note || 'Edición')}</strong><small>${esc(person(v.author.id).name)} · ${esc(fmtDate(v.createdAt))}</small></div></li>`).join('')}</ol>` : '<p class="sf-muted">La sala hereda el Soul de la organización: todavía no tiene versiones propias.</p>'}</section>` : ''}`;
  }

  const ritualRow = (ritual = {}) => `<div class="sf-ritual-row"><input type="text" name="r-name" aria-label="Nombre del ritual" placeholder="Nombre" maxlength="120" value="${esc(ritual.name || '')}"><input type="text" name="r-cadence" aria-label="Cadencia" placeholder="Cadencia (p. ej. lunes)" maxlength="120" value="${esc(ritual.cadence || '')}"><input type="text" name="r-desc" aria-label="Descripción del ritual" placeholder="Qué hacemos" maxlength="600" value="${esc(ritual.description || '')}"><button type="button" class="sf-icon-btn" data-sf="ritual-remove" aria-label="Quitar ritual">${icon('x', 14)}</button></div>`;

  function soulForm(soul) {
    const f = soul.fields || {};
    const area = (name, label, value, rows = 3, hint = '') => `<label class="sf-field"><span>${esc(label)}${hint ? ` <small>${esc(hint)}</small>` : ''}</span><textarea name="${name}" rows="${rows}">${esc(value)}</textarea></label>`;
    return `<form class="sf-form" data-sf-form="soul"><h3 class="sf-form-title" data-focus>${soul.source === 'room' ? 'Editar el Soul' : 'Soul propio de la sala'}</h3>
      ${soul.source !== 'room' ? '<p class="sf-muted">Partís del Soul de la organización. Al guardar, la sala pasa a tener uno propio.</p>' : ''}
      ${area('purpose', 'Propósito', f.purpose, 2)}
      ${area('principles', 'Principios', (f.principles || []).join('\n'), 5, 'uno por línea')}
      <fieldset class="sf-field"><legend>Rituales</legend><div class="sf-rituals-edit">${(f.rituals || []).map(ritualRow).join('')}</div><button type="button" class="sf-btn sf-quiet" data-sf="ritual-add">${icon('plus', 14)}Agregar ritual</button></fieldset>
      ${area('qualityBar', 'Definición de terminado', (f.qualityBar || []).join('\n'), 4, 'una condición por línea')}
      ${area('voice', 'Tono y voz', f.voice, 2)}
      ${area('decisionRules', 'Cómo decidimos', (f.decisionRules || []).join('\n'), 3, 'una regla por línea')}
      ${area('markdown', 'Manifiesto', soul.markdown, 8, 'texto libre; separá párrafos con una línea en blanco')}
      <label class="sf-field"><span>Nota de la versión <small>opcional</small></span><input type="text" name="note" maxlength="500" placeholder="Qué cambió"></label>
      <p class="sf-error" role="alert" hidden></p>
      <div class="sf-actions sf-sticky"><button type="button" class="sf-btn sf-quiet" data-sf="soul-cancel">Cancelar</button><button type="submit" class="sf-btn sf-primary">${icon('check', 14)}Guardar versión</button></div></form>`;
  }

  async function renderSoul(body, alive) {
    if (!ctx.live) { body.innerHTML = notice('El Soul vive en el servidor', offlineText, 'heart'); return; }
    if (!view.soul) {
      const { soul } = await ctx.api.api.get(`/rooms/${room().id}/soul`);
      if (!alive()) return;
      view.soul = soul;
    }
    body.innerHTML = view.editing ? soulForm(view.soul) : soulView(view.soul);
  }

  async function saveSoul(form) {
    const rituals = [...form.querySelectorAll('.sf-ritual-row')].map((row) => ({
      name: row.querySelector('[name=r-name]').value.trim(),
      cadence: row.querySelector('[name=r-cadence]').value.trim(),
      description: row.querySelector('[name=r-desc]').value.trim()
    })).filter((ritual) => ritual.name);
    const data = new FormData(form);
    const payload = {
      baseVersion: view.soul.version,
      markdown: String(data.get('markdown') || ''),
      note: String(data.get('note') || '').trim() || undefined,
      fields: {
        purpose: String(data.get('purpose') || '').trim(), principles: lines(data.get('principles')), rituals,
        qualityBar: lines(data.get('qualityBar')), voice: String(data.get('voice') || '').trim(), decisionRules: lines(data.get('decisionRules'))
      }
    };
    const error = form.querySelector('.sf-error');
    try {
      const { soul } = await ctx.api.api.put(`/rooms/${room().id}/soul`, payload);
      view.soul = soul; view.editing = false; view.versions = null;
      room().soul = soul;
      ctx.toast(`Soul guardado como v${soul.version}`);
      await load(); focusView();
    } catch (issue) {
      error.hidden = false;
      if (issue.code === 'soul_conflict') {
        error.innerHTML = `${esc(issue.message)} <button type="button" class="sf-link" data-sf="soul-latest">Ver la última versión</button>`;
        view.latest = issue.details?.current;
      } else {
        error.textContent = issue.message;
      }
    }
  }

  // --- Meet ------------------------------------------------------------------------

  const kindTag = { agent: 'Agente', guest: 'Invitado' };

  function participantsList(list, source) {
    if (!list.length) return '<p class="sf-muted">Todavía no hay nadie en la reunión.</p>';
    const speaking = new Set((window.AgoraCall?.state().participants || []).filter((p) => p.speaking).map((p) => p.identity));
    return `<ul class="sf-people">${list.map((p) => `<li data-identity="${esc(p.identity || '')}" class="${p.identity && speaking.has(p.identity) ? 'is-speaking' : ''}">${p.person ? ctx.avatar(p.person.id, 28) : `<span class="mc-guest-avatar">${esc((p.name || '?').charAt(0))}</span>`}<span><strong>${esc(p.name)}</strong>${kindTag[p.kind] ? `<span class="sf-chip">${esc(kindTag[p.kind])}</span>` : ''}${p.joinedAt ? `<small>Desde ${esc(fmtDate(p.joinedAt))}</small>` : ''}</span></li>`).join('')}</ul>${source === 'presence' ? '<p class="sf-muted sf-small">Según quienes entraron desde Ágora.</p>' : ''}`;
  }

  const fmtClock = (ms) => { const s = Math.floor((ms || 0) / 1000); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
  const segmentItem = (s) => `<li data-seg="${esc(s.id)}"><span class="mc-at">${esc(fmtClock(s.startMs))}</span><strong>${esc(s.speaker.name)}</strong> ${esc(s.text)}</li>`;

  function meetIndicators(meet) {
    const s = meet.session;
    const chips = [];
    if (s?.status === 'active') chips.push(`<span class="mc-ind is-live">${icon('radio', 12)}Reunión en curso</span>`);
    if (meet.settings?.transcriptionEnabled && (s?.transcribing || meet.agents?.some((a) => a.role === 'scribe'))) chips.push(`<span class="mc-ind">${icon('captions', 12)}Transcribiendo</span>`);
    if (s?.recording) chips.push(`<span class="mc-ind is-rec">${icon('circle-dot', 12)}Grabando</span>`);
    if (!meet.settings?.transcriptionEnabled) chips.push(`<span class="mc-ind is-off">Sin transcripción</span>`);
    return chips.length ? `<div class="mc-indicators" role="status">${chips.join('')}</div>` : '';
  }

  function callControls(meet, r) {
    const call = window.AgoraCall;
    const inCall = call?.state().connected && call.roomId === r.id;
    if (!call?.available()) {
      return `<div class="sf-actions"><a class="sf-btn sf-primary" href="${esc(meet.joinUrl)}" target="_blank" rel="noopener noreferrer">${icon('video', 15)}Unirse en otra pestaña</a></div>`;
    }
    if (!inCall) {
      return `<div class="sf-actions"><button type="button" class="sf-btn sf-primary" data-sf="mc-join">${icon('video', 15)}Unirse a la reunión</button><a class="sf-btn sf-quiet" href="${esc(meet.joinUrl)}" target="_blank" rel="noopener noreferrer">Abrir en otra pestaña</a></div>${meet.can?.publish === false ? '<p class="sf-muted sf-small">Tenés acceso de lectura: entrás a ver y escuchar, sin micrófono ni cámara.</p>' : ''}`;
    }
    const st = call.state();
    return `<div class="sf-actions mc-controls">${st.canPublish ? `<button type="button" class="sf-btn" data-sf="mc-mic" aria-pressed="${st.mic}">${icon(st.mic ? 'mic' : 'mic-off', 14)}${st.mic ? 'Silenciar' : 'Activar micrófono'}</button><button type="button" class="sf-btn" data-sf="mc-cam" aria-pressed="${st.cam}">${icon(st.cam ? 'video' : 'video-off', 14)}${st.cam ? 'Apagar cámara' : 'Encender cámara'}</button>` : ''}<button type="button" class="sf-btn sf-danger" data-sf="mc-leave">${icon('phone-off', 14)}Salir</button></div>`;
  }

  function agentsSection(meet, r) {
    if (meet.provider !== 'livekit') return '';
    const active = meet.agents || [];
    const scribe = active.find((a) => a.role === 'scribe');
    const roomAgents = r.members.map((id) => ctx.M.people[id]).filter((p) => p?.type === 'agent' && p.key !== 'escriba');
    const inCall = window.AgoraCall?.state().connected && window.AgoraCall.roomId === r.id;
    const row = (a) => `<li><span>${ctx.M.people[a.agentId] ? ctx.avatar(a.agentId, 24) : ''}<strong>${esc(a.agent?.name || person(a.agentId).name)}</strong> <span class="sf-chip">${a.role === 'scribe' ? 'Escriba' : 'Especialista'}</span> <small>${a.status === 'joined' ? 'en la llamada' : 'entrando…'}</small></span>${a.role === 'specialist' && inCall ? `<button type="button" class="sf-btn sf-quiet" data-sf="mc-ptt" data-id="${esc(a.agentId)}" title="Mantené apretado y hablale">${icon('mic', 13)}Hablarle</button>` : ''}${meet.can?.inviteAgents ? `<button type="button" class="sf-icon-btn" data-sf="mc-agent-remove" data-id="${esc(a.dispatchId || a.id)}" aria-label="Sacar de la reunión">${icon('x', 14)}</button>` : ''}</li>`;
    return `<section class="sf-section"><h3>Agentes en la reunión</h3>
      ${active.length ? `<ul class="mc-agents">${active.map(row).join('')}</ul>` : '<p class="sf-muted">Ningún agente está en la llamada.</p>'}
      ${meet.can?.inviteAgents ? `<div class="sf-actions mc-invite">${scribe ? '' : `<button type="button" class="sf-btn" data-sf="mc-scribe" ${meet.settings?.transcriptionEnabled ? '' : 'disabled title="La transcripción está apagada"'}>${icon('notebook-pen', 14)}Sumar al Escriba</button>`}
        ${roomAgents.length ? `<label class="mc-select"><span class="sr-only">Agente</span><select data-mc="agent">${roomAgents.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}</select></label><button type="button" class="sf-btn" data-sf="mc-invite">${icon('user-round-plus', 14)}Invitar a la reunión</button>` : ''}</div>
        <p class="sf-muted sf-small">También podés escribir en el chat «invitá a Clara a la reunión». Los especialistas hablan sólo si los nombran${meet.settings?.agentSpeakPolicy === 'push_to_talk' ? ' con «Hablarle»' : ' o con «Hablarle»'}.</p>` : ''}</section>`;
  }

  function transcriptSection(meet) {
    if (meet.provider !== 'livekit') return '';
    const segments = view.transcript || [];
    const s = meet.session;
    const done = !s && view.lastSession?.summary;
    return `<section class="sf-section"><h3>Transcripción en vivo</h3>
      <ol class="mc-transcript" aria-live="polite" data-mc="transcript">${segments.map(segmentItem).join('')}</ol>
      ${segments.length ? '' : `<p class="sf-muted sf-small" data-mc="transcript-empty">${meet.settings?.transcriptionEnabled ? 'Cuando el Escriba esté en la llamada, lo que se diga aparece acá, por hablante.' : 'La transcripción está apagada en esta sala.'}</p>`}
      ${s?.status === 'active' && meet.can?.publish ? `<div class="sf-actions"><button type="button" class="sf-btn sf-quiet" data-sf="mc-end">${icon('square', 13)}Terminar y resumir</button></div>` : ''}
      ${done ? `<p class="sf-muted sf-small">La minuta de la última reunión ya está en el chat de la sala.</p>` : ''}</section>`;
  }

  function privacySection(meet) {
    if (meet.provider !== 'livekit') return '';
    const st = meet.settings || {};
    if (!meet.can?.manage) {
      return `<section class="sf-section"><h3>Privacidad</h3><ul class="sf-checklist"><li>${icon(st.transcriptionEnabled ? 'check' : 'x', 13)}<span>Transcripción ${st.transcriptionEnabled ? 'activada' : 'apagada'}</span></li><li>${icon(st.recordingEnabled ? 'check' : 'x', 13)}<span>Grabación ${st.recordingEnabled ? 'habilitada (con consentimiento)' : 'apagada'}</span></li><li>${icon('clock', 13)}<span>Las transcripciones se guardan ${esc(st.retentionDays)} días</span></li></ul></section>`;
    }
    return `<section class="sf-section"><h3>Privacidad y consentimiento</h3><form class="sf-form" data-sf-form="meet-settings">
      <label class="sf-switch"><input type="checkbox" name="transcriptionEnabled" ${st.transcriptionEnabled ? 'checked' : ''}><span>Transcribir las reuniones</span></label>
      <label class="sf-switch"><input type="checkbox" name="scribeAutoJoin" ${st.scribeAutoJoin ? 'checked' : ''}><span>El Escriba entra solo al empezar</span></label>
      <label class="sf-switch"><input type="checkbox" name="recordingEnabled" ${st.recordingEnabled ? 'checked' : ''}><span>Grabar (audio y video, requiere consentimiento)</span></label>
      <label class="sf-field"><span>Los agentes hablan</span><select name="agentSpeakPolicy"><option value="addressed" ${st.agentSpeakPolicy === 'addressed' ? 'selected' : ''}>Cuando los nombran</option><option value="push_to_talk" ${st.agentSpeakPolicy === 'push_to_talk' ? 'selected' : ''}>Sólo con «Hablarle»</option></select></label>
      <label class="sf-field"><span>Guardar transcripciones (días)</span><input type="number" name="retentionDays" min="1" max="3650" value="${esc(st.retentionDays)}"></label>
      ${meet.session?.status === 'active' && st.recordingEnabled ? `<div class="sf-actions"><button type="button" class="sf-btn" data-sf="mc-rec" data-action="${meet.session.recording ? 'stop' : 'start'}">${icon('circle-dot', 13)}${meet.session.recording ? 'Detener grabación' : 'Empezar a grabar'}</button></div>` : ''}
      <div class="sf-actions"><button type="submit" class="sf-btn sf-primary">${icon('check', 14)}Guardar</button></div></form></section>`;
  }

  function guestSection(meet) {
    if (meet.provider !== 'livekit' || !meet.can?.inviteAgents) return '';
    const links = view.guestLinks || [];
    return `<section class="sf-section"><h3>Invitados externos</h3>
      ${links.length ? `<ul class="sf-rows">${links.map((l) => `<li class="mc-guest-link"><span><strong>${esc(l.label || 'Enlace de invitado')}</strong><small>Vence ${esc(fmtDate(l.expiresAt))}${l.canPublish ? '' : ' · sólo ver y escuchar'}</small></span><button type="button" class="sf-icon-btn" data-sf="mc-guest-revoke" data-id="${esc(l.id)}" aria-label="Revocar enlace">${icon('x', 14)}</button></li>`).join('')}</ul>` : ''}
      <div class="sf-actions"><button type="button" class="sf-btn" data-sf="mc-guest">${icon('link', 14)}Crear enlace de invitado</button></div>
      <p class="sf-muted sf-small">El enlace vence (24 h por defecto) y sólo deja entrar a esta reunión, sin acceso a la sala.</p></section>`;
  }

  const dockMedia = window.matchMedia('(min-width: 761px)');
  const canDockMeet = () => dockMedia.matches;
  let dockState = { provider: null, roomId: null, url: '' };

  function jitsiEmbedUrl(joinUrl) {
    const [base, hash = ''] = String(joinUrl).split('#');
    const keep = hash.split('&').filter((part) => part.startsWith('userInfo.'));
    const config = ['config.prejoinPageEnabled=false', 'config.prejoinConfig.enabled=false', 'config.disableDeepLinking=true', 'interfaceConfig.MOBILE_APP_PROMO=false'];
    return `${base}#${[...config, ...keep].join('&')}`;
  }

  function showDock(title) {
    const name = document.getElementById('meet-dock-title');
    if (name) name.textContent = title || 'Reunión';
    document.getElementById('app')?.classList.add('meet-live', 'meet-docked');
  }

  function holdDock() {
    document.getElementById('app')?.classList.remove('meet-docked');
  }

  function resumeDock() {
    if (!dockState.roomId) return;
    showDock(room()?.name);
    if (dockState.provider === 'livekit') window.AgoraCall?.mount(document.getElementById('meet-dock-frame'), dockState.roomId);
  }

  function openJitsiDock(url) {
    const r = room();
    const frame = document.getElementById('meet-dock-frame');
    if (!r || !frame || !url || !canDockMeet()) return false;
    const src = jitsiEmbedUrl(url);
    let iframe = frame.querySelector('iframe');
    if (!iframe || iframe.dataset.src !== src) {
      iframe = document.createElement('iframe');
      iframe.dataset.src = src;
      iframe.title = `Reunión de ${r.name}`;
      iframe.allow = 'camera; microphone; fullscreen; display-capture; autoplay; clipboard-write';
      iframe.allowFullscreen = true;
      iframe.src = src;
      frame.replaceChildren(iframe);
    }
    dockState = { provider: 'jitsi', roomId: r.id, url };
    showDock(r.name);
    if (ctx.live) ctx.api.api.post(`/rooms/${r.id}/meet/join`, {}).catch(() => undefined);
    close();
    return true;
  }

  async function leaveDock(options = {}) {
    const roomId = dockState.roomId || window.AgoraCall?.roomId || null;
    const provider = dockState.provider || (window.AgoraCall?.state().connected ? 'livekit' : null);
    dockState = { provider: null, roomId: null, url: '' };
    document.getElementById('meet-dock-frame')?.replaceChildren();
    document.getElementById('app')?.classList.remove('meet-docked', 'meet-live');
    if (provider === 'livekit') await window.AgoraCall?.leave();
    if (ctx?.live && roomId) ctx.api.api.post(`/rooms/${roomId}/meet/leave`, {}).catch(() => undefined);
    if (!options.silent) ctx?.toast?.('Saliste de la reunión');
  }

  function wireMeetDock() {
    document.getElementById('app')?.addEventListener('click', (event) => {
      const button = event.target.closest('[data-meet-dock]');
      if (!button) return;
      const action = button.dataset.meetDock;
      if (action === 'chat') holdDock();
      if (action === 'show') resumeDock();
      if (action === 'external' && dockState.url) window.open(dockState.url.split('#')[0], '_blank', 'noopener');
      if (action === 'leave') leaveDock();
    });
    for (const id of ['tab-chat', 'tab-files', 'tab-panel']) {
      document.getElementById(id)?.addEventListener('click', () => {
        if (document.getElementById('app')?.classList.contains('meet-docked')) holdDock();
      });
    }
  }

  async function renderMeet(body, alive) {
    const r = room();
    if (!ctx.live) {
      const url = `https://meet.jit.si/agora-estudio-norte-${encodeURIComponent(r.slug || r.id)}`;
      const here = canDockMeet();
      body.innerHTML = `${meetCard(r, 'jitsi', url.split('/').pop())}<div class="sf-actions">${here ? `<button type="button" class="sf-btn sf-primary" data-sf="meet-join" data-url="${esc(url)}">${icon('video', 15)}Abrir la reunión acá</button>` : ''}<a class="sf-btn ${here ? 'sf-quiet' : 'sf-primary'}" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${icon('video', 15)}${here ? 'Abrir en otra pestaña' : 'Unirse a la reunión'}</a></div>${notice('Presencia sin servidor', 'En la demo local abrís la sala de Jitsi, pero Ágora no sabe quién está adentro. ' + offlineText, 'circle-help')}`;
      return;
    }
    const { meet } = await ctx.api.api.get(`/rooms/${r.id}/meet`);
    if (!alive()) return;
    view.meet = meet;
    if (meet.provider !== 'livekit') {
      const joined = meet.participants.some((p) => p.person?.id === ctx.M.currentUser);
      const here = canDockMeet();
      body.innerHTML = `${meetCard(r, meet.provider, meet.roomName)}
        <div class="sf-actions">${here ? `<button type="button" class="sf-btn sf-primary" data-sf="meet-join" data-url="${esc(meet.joinUrl)}">${icon('video', 15)}${joined ? 'Volver a la reunión acá' : 'Abrir la reunión acá'}</button>` : ''}<a class="sf-btn ${here ? 'sf-quiet' : 'sf-primary'}" href="${esc(meet.joinUrl)}" target="_blank" rel="noopener noreferrer">${icon('video', 15)}${here ? 'Abrir en otra pestaña' : (joined ? 'Volver a la reunión' : 'Unirse a la reunión')}</a><button type="button" class="sf-btn" data-sf="meet-copy">${icon('link', 14)}Copiar enlace</button>${joined ? `<button type="button" class="sf-btn sf-quiet" data-sf="meet-leave">Salir</button>` : ''}</div>
        <section class="sf-section" aria-live="polite"><h3>En la reunión <span class="sf-count">${meet.participants.length}</span></h3>${participantsList(meet.participants, meet.participantsSource)}</section>
        <p class="sf-muted sf-small">La reunión es permanente: el mismo enlace sirve siempre para esta sala. Para sumar agentes con voz, transcripción y minuta, configurá LiveKit en el servidor.</p>`;
      return;
    }
    const [agentsData, transcriptData, guestsData] = await Promise.all([
      ctx.api.api.get(`/rooms/${r.id}/meet/agents`).catch(() => ({ dispatches: [] })),
      ctx.api.api.get(`/rooms/${r.id}/meet/transcript`).catch(() => ({ session: null, segments: [] })),
      meet.can?.inviteAgents ? ctx.api.api.get(`/rooms/${r.id}/meet/guests`).catch(() => ({ links: [] })) : { links: [] }
    ]);
    if (!alive()) return;
    meet.agents = (agentsData.dispatches || []).map((d) => ({ ...d, dispatchId: d.id }));
    const activeSession = meet.session && transcriptData.session?.id === meet.session.id;
    view.transcript = activeSession ? transcriptData.segments.slice(-200) : [];
    view.lastSession = transcriptData.session;
    view.guestLinks = guestsData.links || [];
    body.innerHTML = `${meetCard(r, meet.provider, meet.roomName)}${meetIndicators(meet)}
      ${callControls(meet, r)}
      <div class="mc-stage-slot" data-mc="stage"></div>
      <section class="sf-section" aria-live="polite"><h3>En la reunión <span class="sf-count">${meet.participants.length}</span></h3>${participantsList(meet.participants, meet.participantsSource)}</section>
      ${agentsSection(meet, r)}
      ${transcriptSection(meet)}
      ${guestSection(meet)}
      ${privacySection(meet)}`;
    const stageHost = document.getElementById('app')?.classList.contains('meet-docked')
      ? document.getElementById('meet-dock-frame')
      : body.querySelector('[data-mc="stage"]');
    window.AgoraCall?.mount(stageHost, r.id);
    const list = body.querySelector('[data-mc="transcript"]');
    if (list) list.scrollTop = list.scrollHeight;
  }

  function appendSegments(segments) {
    const list = drawer.querySelector('[data-mc="transcript"]');
    if (!list || !view.meet) return false;
    drawer.querySelector('[data-mc="transcript-empty"]')?.remove();
    const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
    for (const segment of segments) {
      if (list.querySelector(`[data-seg="${CSS.escape(segment.id)}"]`)) continue;
      list.insertAdjacentHTML('beforeend', segmentItem(segment));
      (view.transcript ||= []).push(segment);
    }
    if (nearBottom) list.scrollTop = list.scrollHeight;
    return true;
  }

  async function meetAction(action, button) {
    const r = room();
    const base = `/rooms/${r.id}/meet`;
    const call = window.AgoraCall;
    switch (action) {
      case 'mc-join': {
        const joined = await guarded(button, async () => {
          const { meet } = await ctx.api.api.post(`${base}/join`, {});
          const state = await call.join({ serverUrl: meet.serverUrl, token: meet.token, roomId: r.id });
          return { state, joinUrl: meet.joinUrl };
        });
        if (joined) {
          ctx.toast('Entraste a la reunión');
          if (canDockMeet()) {
            document.getElementById('meet-dock-frame')?.replaceChildren();
            dockState = { provider: 'livekit', roomId: r.id, url: joined.joinUrl || view.meet?.joinUrl || '' };
            showDock(r.name);
            window.AgoraCall?.mount(document.getElementById('meet-dock-frame'), r.id);
            close();
          } else load();
        }
        break;
      }
      case 'mc-leave': await leaveDock(); if (drawer.open) load(); break;
      case 'mc-mic': await guarded(button, () => call.toggleMic()); load(); break;
      case 'mc-cam': await guarded(button, () => call.toggleCam()); load(); break;
      case 'mc-scribe':
        if (await guarded(button, () => ctx.api.api.post(`${base}/agents`, { role: 'scribe' })) !== undefined) { ctx.toast('El Escriba está entrando a la reunión'); load(); }
        break;
      case 'mc-invite': {
        const agentId = drawer.querySelector('[data-mc="agent"]')?.value;
        if (!agentId) return;
        if (await guarded(button, () => ctx.api.api.post(`${base}/agents`, { agentId, role: 'specialist' })) !== undefined) { ctx.toast(`${person(agentId).name} está entrando a la reunión`); load(); }
        break;
      }
      case 'mc-agent-remove':
        if (await guarded(button, () => ctx.api.api.del(`${base}/agents/${encodeURIComponent(button.dataset.id)}`)) !== undefined) load();
        break;
      case 'mc-end':
        if (!window.confirm('¿Terminar la reunión? El Escriba arma la minuta y la publica en el chat.')) return;
        await call?.leave();
        if (await guarded(button, () => ctx.api.api.post(`${base}/end`, {})) !== undefined) { ctx.toast('Reunión terminada: la minuta llega en un momento'); load(); }
        break;
      case 'mc-rec': {
        const done = await guarded(button, () => ctx.api.api.post(`${base}/recording`, { action: button.dataset.action }));
        if (done !== undefined) { ctx.toast(button.dataset.action === 'start' ? 'Grabando' : 'Grabación detenida'); load(); }
        break;
      }
      case 'mc-guest': {
        const label = window.prompt('¿Para quién es el enlace? (opcional)', '') ?? null;
        if (label === null) return;
        const data = await guarded(button, () => ctx.api.api.post(`${base}/guests`, { label: label.trim() || undefined, expiresInHours: 24 }));
        if (!data) return;
        try { await navigator.clipboard.writeText(data.link.url); ctx.toast('Enlace de invitado copiado'); } catch { window.prompt('Copiá el enlace de invitado', data.link.url); }
        load();
        break;
      }
      case 'mc-guest-revoke':
        if (await guarded(button, () => ctx.api.api.del(`${base}/guests/${encodeURIComponent(button.dataset.id)}`)) !== undefined) { ctx.toast('Enlace revocado'); load(); }
        break;
    }
  }

  async function saveMeetSettings(form) {
    const data = new FormData(form);
    const next = {
      transcriptionEnabled: data.get('transcriptionEnabled') === 'on',
      scribeAutoJoin: data.get('scribeAutoJoin') === 'on',
      recordingEnabled: data.get('recordingEnabled') === 'on',
      agentSpeakPolicy: String(data.get('agentSpeakPolicy') || 'addressed'),
      retentionDays: Number(data.get('retentionDays')) || 90
    };
    if (next.recordingEnabled && !view.meet.settings.recordingEnabled) {
      if (!window.confirm('Para grabar, confirmá que todas las personas de la reunión (incluidos invitados) saben que se graba y están de acuerdo.')) return;
      next.recordingConsent = true;
    }
    const done = await guarded(form.querySelector('[type=submit]'), () => ctx.api.api.put(`/rooms/${room().id}/meet/settings`, next));
    if (done) { ctx.toast('Privacidad de la reunión guardada'); load(); }
  }

  function meetCard(r, provider, roomName) {
    const label = provider === 'livekit' ? 'LiveKit' : 'Jitsi Meet (desarrollo)';
    return `<div class="sf-card sf-meet" data-focus><span class="sf-meet-icon">${icon('video', 22)}</span><div><h3>Sala permanente de ${esc(r.name)}</h3><p>${esc(label)} · <code>${esc(roomName)}</code></p></div></div>`;
  }

  // --- Workflows -------------------------------------------------------------------

  const stepName = (step) => step.name || step.id || 'Paso';
  const stepKind = (step) => step.type || '';
  const stepStatus = (step) => step.status || 'pending';
  const outputText = (output) => {
    if (!output || typeof output !== 'object') return typeof output === 'string' ? output : '';
    if (typeof output.summary === 'string') return output.summary;
    if (typeof output.text === 'string') return output.text;
    if (typeof output.comment === 'string' && output.comment) return output.comment;
    return '';
  };
  const inputFields = (inputs = {}) => Object.entries(inputs).map(([name, spec]) => {
    const id = `wf-in-${name.replace(/[^a-z0-9_-]/gi, '')}`;
    const value = spec.default === undefined || typeof spec.default === 'object' ? '' : String(spec.default);
    const control = spec.type === 'boolean'
      ? `<input id="${id}" type="checkbox" data-wf-input="${esc(name)}" data-type="boolean" ${spec.default ? 'checked' : ''}>`
      : `<input id="${id}" type="text" data-wf-input="${esc(name)}" data-type="${esc(spec.type || 'string')}" value="${esc(value)}" ${spec.required ? 'required' : ''} ${spec.type === 'number' ? 'inputmode="decimal"' : ''}>`;
    return `<label class="sf-field" for="${id}"><span>${esc(name)}${spec.required ? '' : ' <small>(opcional)</small>'}</span>${spec.description ? `<small>${esc(spec.description)}</small>` : ''}${control}</label>`;
  }).join('');
  const statusBadge = (status) => `<span class="sf-status is-${esc(String(status).replace(/[^a-z_]/g, ''))}">${esc(statusLabels[status] || status)}</span>`;

  async function renderWorkflows(body, alive) {
    if (!ctx.live) { body.innerHTML = notice('Workflows necesita el servidor', offlineText, 'workflow'); return; }
    const base = `/rooms/${room().id}/workflows`;
    const runRow = (run) => `<li><button type="button" class="sf-row" data-sf="wf-open-run" data-id="${esc(run.id)}" data-workflow="${esc(run.workflowId)}"><span><strong>${esc(run.name || 'Ejecución')}</strong><small>${esc(fmtDate(run.createdAt))}</small></span>${statusBadge(stepStatus(run))}</button></li>`;
    if (view.runId) {
      const { run } = await ctx.api.api.get(`/rooms/${room().id}/runs/${view.runId}`);
      if (!alive()) return;
      view.run = run;
      view.workflowId = view.workflowId || run.workflowId;
      const steps = run.steps || [];
      body.innerHTML = `<button type="button" class="sf-back" data-sf="wf-back-detail">${icon('chevron-left', 14)}Volver al workflow</button>
        <div class="sf-card"><h3 data-focus>${esc(run.name || 'Ejecución')}</h3><p class="sf-meta">${statusBadge(stepStatus(run))}<small>Iniciada ${esc(fmtDate(run.createdAt))}</small></p>${run.error ? `<p class="sf-error-text">${esc(run.error.message)}</p>` : ''}</div>
        <ol class="sf-steps" aria-live="polite">${steps.map((step) => {
          const status = stepStatus(step);
          const text = outputText(step.output);
          return `<li class="is-${esc(status)}"><div class="sf-step-head"><strong>${esc(stepName(step))}</strong>${statusBadge(status)}</div>${stepKind(step) ? `<small>${esc(kindLabels[stepKind(step)] || stepKind(step))}</small>` : ''}${step.error ? `<p class="sf-error-text">${esc(step.error.message || step.error)}</p>` : ''}${text ? `<p>${esc(text)}</p>` : ''}${needsDecision(step) ? `<div class="sf-actions"><button type="button" class="sf-btn sf-primary" data-sf="wf-approve" data-id="${esc(step.id)}">${icon('check', 14)}Aprobar</button><button type="button" class="sf-btn" data-sf="wf-reject" data-id="${esc(step.id)}">Rechazar</button></div>` : ''}</li>`;
        }).join('') || '<li class="sf-muted">La ejecución todavía no tiene pasos.</li>'}</ol>
        ${finished.has(stepStatus(run)) ? '' : '<p class="sf-muted sf-small">El avance se actualiza en vivo.</p>'}`;
      return;
    }
    if (view.workflowId) {
      const [{ workflow }, runsData] = await Promise.all([
        ctx.api.api.get(`${base}/${view.workflowId}`),
        ctx.api.api.get(`${base}/${view.workflowId}/runs?limit=10`).catch(() => ({ runs: [] }))
      ]);
      if (!alive()) return;
      view.workflow = workflow;
      const runs = ctx.api.list(runsData, 'runs');
      const steps = workflow.definition?.steps || [];
      const fields = inputFields(workflow.inputs);
      body.innerHTML = `<button type="button" class="sf-back" data-sf="wf-back-list">${icon('chevron-left', 14)}Todos los workflows</button>
        <div class="sf-card"><h3 data-focus>${esc(workflow.name)}</h3>${workflow.description ? `<p>${esc(workflow.description)}</p>` : ''}<p class="sf-meta"><span class="sf-badge${workflow.source === 'room' ? ' is-own' : ''}">${workflow.source === 'room' ? 'Personalizado en la sala' : workflow.source === 'org' ? 'De la organización' : 'Plantilla'}</span><small>v${esc(workflow.version)}</small></p></div>
        <section class="sf-section"><h3>Pasos</h3><ol class="sf-steps">${steps.map((step) => `<li><div class="sf-step-head"><strong>${esc(stepName(step))}</strong>${stepKind(step) ? `<span class="sf-chip">${esc(kindLabels[stepKind(step)] || stepKind(step))}</span>` : ''}</div>${step.description ? `<small>${esc(step.description)}</small>` : ''}</li>`).join('') || '<li class="sf-muted">Sin pasos definidos.</li>'}</ol></section>
        ${fields ? `<section class="sf-section"><h3>Datos para iniciar</h3><div class="sf-form">${fields}</div></section>` : ''}
        <div class="sf-actions sf-sticky"><button type="button" class="sf-btn sf-primary" data-sf="wf-run">${icon('play', 14)}Iniciar ejecución</button></div>
        ${runs.length ? `<section class="sf-section"><h3>Ejecuciones recientes</h3><ul class="sf-rows">${runs.map(runRow).join('')}</ul></section>` : ''}`;
      return;
    }
    const [data, runsData, schedulesData] = await Promise.all([
      ctx.api.api.get(base),
      ctx.api.api.get(`/rooms/${room().id}/runs?limit=5`).catch(() => ({ runs: [] })),
      ctx.api.api.get(`/rooms/${room().id}/schedules`).catch(() => ({ schedules: [] }))
    ]);
    if (!alive()) return;
    const workflows = ctx.api.list(data, 'workflows');
    const runs = ctx.api.list(runsData, 'runs');
    view.workflows = workflows;
    view.schedules = ctx.api.list(schedulesData, 'schedules');
    if (view.scheduleRunsFor) {
      const history = await ctx.api.api.get(`/rooms/${room().id}/schedules/${view.scheduleRunsFor}/runs?limit=10`).catch(() => ({ runs: [] }));
      if (!alive()) return;
      view.scheduleRuns = history.runs || [];
    }
    const card = (w) => `<li><button type="button" class="sf-row" data-sf="wf-open" data-id="${esc(w.id)}"><span class="sf-row-icon">${icon('workflow', 16)}</span><span><strong>${esc(w.name)}</strong><small>${esc(w.description || '')}${w.stepCount ? ` · ${w.stepCount} pasos` : ''}</small></span>${icon('chevron-right', 14)}</button></li>`;
    body.innerHTML = `<p class="sf-muted" data-focus>Secuencias deterministas de pasos: agentes, herramientas y aprobaciones humanas.</p>
      ${runs.length ? `<section class="sf-section"><h3>Últimas ejecuciones</h3><ul class="sf-rows">${runs.map(runRow).join('')}</ul></section>` : ''}
      ${workflows.length ? `<section class="sf-section"><h3>Disponibles en la sala</h3><ul class="sf-rows">${workflows.map(card).join('')}</ul></section>` : notice('Sin workflows', 'Esta sala todavía no tiene workflows.', 'workflow')}
      ${schedulesSection()}`;
  }

  // --- Rutinas (schedules) -----------------------------------------------------------

  const TIMEZONES = ['Europe/Madrid', 'America/New_York', 'America/Argentina/Buenos_Aires', 'America/Mexico_City', 'UTC'];
  const runStatusLabels = { queued: 'En cola', started: 'Disparada', skipped_overlap: 'Omitida (seguía la anterior)', skipped_catch_up: 'Omitida (servidor apagado)', failed: 'Falló' };
  const fmtNext = (iso, tz) => iso ? new Date(iso).toLocaleString('es-AR', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—';

  function targetLabel(s) {
    if (s.target?.type === 'workflow') return `Workflow «${(view.workflows || []).find((w) => w.id === s.target.workflowId)?.name || s.target.workflowId}»`;
    if (s.target?.type === 'agent_task') return `Tarea para ${person(s.target.agentId).name}`;
    return '';
  }

  function schedulesSection() {
    const list = view.schedules || [];
    const editable = canEditRoom();
    const item = (s) => `<li class="rt-item${s.enabled ? '' : ' is-paused'}"><div class="rt-head"><strong>${esc(s.name)}</strong>${s.enabled ? `<span class="sf-status is-running">Activa</span>` : `<span class="sf-status is-waiting">En pausa</span>`}</div>
      <div class="rt-meta"><code>${esc(s.cron)}</code><span>${esc(s.timezone)}</span><span>· ${esc(targetLabel(s))}</span></div>
      <div class="rt-meta">${s.enabled ? `Próxima: ${esc(fmtNext(s.nextRunAt, s.timezone))}` : 'No va a correr hasta que la reanudes'}${s.catchUp === 'run_once' ? ' · si el servidor estuvo apagado, corre una vez al volver' : ''}</div>
      <div class="sf-actions">${editable ? `<button type="button" class="sf-btn sf-quiet" data-sf="rt-toggle" data-id="${esc(s.id)}" data-enabled="${s.enabled}">${icon(s.enabled ? 'pause' : 'play', 13)}${s.enabled ? 'Pausar' : 'Reanudar'}</button><button type="button" class="sf-btn sf-quiet" data-sf="rt-run" data-id="${esc(s.id)}">${icon('play', 13)}Correr ahora</button>` : ''}<button type="button" class="sf-btn sf-quiet" data-sf="rt-history" data-id="${esc(s.id)}" aria-expanded="${view.scheduleRunsFor === s.id}">${icon('history', 13)}Historial</button>${editable ? `<button type="button" class="sf-icon-btn" data-sf="rt-delete" data-id="${esc(s.id)}" aria-label="Borrar rutina">${icon('trash', 14)}</button>` : ''}</div>
      ${view.scheduleRunsFor === s.id ? `<ol class="rt-runs">${(view.scheduleRuns || []).map((r) => `<li><span>${esc(fmtNext(r.slotAt, s.timezone))}${r.trigger === 'manual' ? ' · manual' : r.trigger === 'catch_up' ? ' · recuperada' : ''}</span>${statusBadge(r.outcome && r.status === 'started' ? r.outcome : r.status)}</li>`).join('') || '<li class="sf-muted">Todavía no corrió.</li>'}</ol>` : ''}</li>`;
    return `<section class="sf-section"><h3>${icon('calendar-clock', 15)} Rutinas <span class="sf-count">${list.length}</span></h3>
      <p class="sf-muted sf-small">Corren solas según un cron, en la zona horaria que elijas. Cada horario corre una sola vez, aunque el servidor se reinicie.</p>
      ${list.length ? `<ul class="rt-list">${list.map(item).join('')}</ul>` : ''}
      ${editable ? (view.scheduleForm ? scheduleForm() : `<div class="sf-actions"><button type="button" class="sf-btn" data-sf="rt-new">${icon('plus', 14)}Nueva rutina</button></div>`) : ''}</section>`;
  }

  function scheduleForm() {
    const workflows = view.workflows || [];
    const agents = room().members.map((id) => ctx.M.people[id]).filter((p) => p?.type === 'agent');
    return `<form class="sf-form rt-form" data-sf-form="schedule"><h4>Nueva rutina</h4>
      <label class="sf-field"><span>Nombre</span><input name="name" required maxlength="120" placeholder="Resumen diario"></label>
      <div class="sf-row-2"><label class="sf-field"><span>Cron <small>min hora día mes díaSemana</small></span><input name="cron" required value="0 9 * * 1-5" data-rt="cron"></label>
      <label class="sf-field"><span>Zona horaria</span><select name="timezone" data-rt="tz">${TIMEZONES.map((tz) => `<option>${esc(tz)}</option>`).join('')}</select></label></div>
      <p class="sf-muted sf-small" data-rt="preview" aria-live="polite"></p>
      <label class="sf-field"><span>Qué hace</span><select name="targetType" data-rt="type"><option value="workflow">Iniciar un workflow</option><option value="agent_task">Pedirle una tarea a un agente</option></select></label>
      <label class="sf-field" data-rt-for="workflow"><span>Workflow</span><select name="workflowId">${workflows.map((w) => `<option value="${esc(w.id)}">${esc(w.name)}</option>`).join('')}</select></label>
      <label class="sf-field" data-rt-for="agent_task" hidden><span>Agente</span><select name="agentId">${agents.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}</select></label>
      <label class="sf-field" data-rt-for="agent_task" hidden><span>Instrucción</span><textarea name="instruction" rows="2" maxlength="4000" placeholder="Prepará el resumen del día con lo pendiente"></textarea></label>
      <label class="sf-field"><span>Si el servidor estuvo apagado a esa hora</span><select name="catchUp"><option value="skip">Saltear ese horario</option><option value="run_once">Correr una vez al volver</option></select></label>
      <p class="sf-error" role="alert" hidden></p>
      <div class="sf-actions"><button type="button" class="sf-btn sf-quiet" data-sf="rt-cancel">Cancelar</button><button type="submit" class="sf-btn sf-primary">${icon('check', 14)}Crear rutina</button></div></form>`;
  }

  let previewTimer;
  function previewCron(form) {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(async () => {
      const out = form.querySelector('[data-rt="preview"]');
      const cron = form.querySelector('[data-rt="cron"]').value.trim();
      const tz = form.querySelector('[data-rt="tz"]').value;
      try {
        const data = await ctx.api.api.get(`/schedules/preview?cron=${encodeURIComponent(cron)}&timezone=${encodeURIComponent(tz)}&count=3`);
        out.textContent = 'Próximas: ' + data.upcoming.map((d) => fmtNext(d, tz)).join(' · ');
      } catch (error) { out.textContent = error.message; }
    }, 300);
  }

  async function saveSchedule(form) {
    const data = new FormData(form);
    const type = data.get('targetType');
    const target = type === 'workflow'
      ? { type, workflowId: String(data.get('workflowId') || ''), inputs: {} }
      : { type, agentId: String(data.get('agentId') || ''), instruction: String(data.get('instruction') || '').trim() };
    const payload = { name: String(data.get('name') || '').trim(), cron: String(data.get('cron') || '').trim(), timezone: String(data.get('timezone')), catchUp: String(data.get('catchUp')), target };
    const error = form.querySelector('.sf-error');
    try {
      await ctx.api.api.post(`/rooms/${room().id}/schedules`, payload);
      view.scheduleForm = false;
      ctx.toast('Rutina creada');
      load();
    } catch (issue) { error.hidden = false; error.textContent = issue.message; }
  }

  async function scheduleAction(action, button) {
    const base = `/rooms/${room().id}/schedules`;
    const id = button.dataset.id;
    switch (action) {
      case 'rt-new': view.scheduleForm = true; await load(); { const form = drawer.querySelector('[data-sf-form="schedule"]'); if (form) { previewCron(form); form.querySelector('input').focus(); } } break;
      case 'rt-cancel': view.scheduleForm = false; load(); break;
      case 'rt-toggle':
        if (await guarded(button, () => ctx.api.api.post(`${base}/${id}/${button.dataset.enabled === 'true' ? 'pause' : 'resume'}`, {})) !== undefined) load();
        break;
      case 'rt-run':
        if (await guarded(button, () => ctx.api.api.post(`${base}/${id}/run`, {})) !== undefined) { ctx.toast('Rutina disparada'); view.scheduleRunsFor = id; load(); }
        break;
      case 'rt-history': view.scheduleRunsFor = view.scheduleRunsFor === id ? null : id; load(); break;
      case 'rt-delete':
        if (!window.confirm('¿Borrar esta rutina? Las ejecuciones ya hechas quedan en el historial de la sala.')) return;
        if (await guarded(button, () => ctx.api.api.del(`${base}/${id}`)) !== undefined) { ctx.toast('Rutina borrada'); load(); }
        break;
    }
  }

  function readInputs() {
    const inputs = {};
    for (const field of drawer.querySelectorAll('[data-wf-input]')) {
      const name = field.dataset.wfInput;
      if (field.dataset.type === 'boolean') { inputs[name] = field.checked; continue; }
      const value = field.value.trim();
      if (!value) continue;
      if (field.dataset.type === 'number') { const n = Number(value.replace(',', '.')); inputs[name] = Number.isFinite(n) ? n : value; }
      else if (field.dataset.type === 'object') { try { inputs[name] = JSON.parse(value); } catch { inputs[name] = value; } }
      else inputs[name] = value;
    }
    return inputs;
  }

  async function startRun(button) {
    const missing = [...drawer.querySelectorAll('[data-wf-input][required]')].find((field) => !field.value.trim());
    if (missing) { missing.focus(); ctx.toast('Completá los datos para iniciar'); return; }
    const data = await guarded(button, () => ctx.api.api.post(`/rooms/${room().id}/workflows/${view.workflowId}/runs`, { inputs: readInputs(), idempotencyKey: uid() }));
    if (!data) return;
    view.runId = data.run.id;
    ctx.toast('Ejecución iniciada');
    await load(); focusView();
  }

  async function decideStep(button, decision) {
    const base = `/rooms/${room().id}/runs/${view.runId}/steps/${encodeURIComponent(button.dataset.id)}/${decision}`;
    const done = await guarded(button, () => ctx.api.api.post(base, {}));
    if (done === undefined) return;
    ctx.toast(decision === 'approve' ? 'Paso aprobado' : 'Paso rechazado');
    load();
  }

  // --- Tools -----------------------------------------------------------------------

  async function renderTools(body, alive) {
    if (!ctx.live) { body.innerHTML = notice('Tools necesita el servidor', offlineText, 'wrench'); return; }
    const [data, approvalsData] = await Promise.all([
      ctx.api.api.get(`/rooms/${room().id}/tools`),
      ctx.api.api.get(`/rooms/${room().id}/approvals?status=pending`).catch(() => ({ approvals: [] }))
    ]);
    if (!alive()) return;
    const tools = ctx.api.list(data, 'tools');
    const approvals = ctx.api.list(approvalsData, 'approvals');
    view.tools = tools;
    const groups = new Map();
    for (const tool of tools) {
      const category = tool.category || 'General';
      if (!groups.has(category)) groups.set(category, []);
      groups.get(category).push(tool);
    }
    const editable = canEditRoom();
    const approvalItem = (a) => `<li class="sf-tool"><div class="sf-tool-copy"><div><strong>${esc(a.toolName)}</strong> ${a.risk ? `<span class="sf-risk is-${esc(a.risk)}">${esc(tx(riskLabels[a.risk] || a.risk))}</span>` : ''}</div><p>Lo pidió ${esc(person(a.requestedBy?.id).name)} · ${esc(fmtDate(a.createdAt))}</p></div>${editable ? `<div class="sf-actions"><button type="button" class="sf-btn sf-primary" data-sf="ap-approve" data-id="${esc(a.id)}">${icon('check', 14)}Aprobar</button><button type="button" class="sf-btn" data-sf="ap-reject" data-id="${esc(a.id)}">Rechazar</button></div>` : ''}</li>`;
    body.innerHTML = `<p class="sf-muted" data-focus>Lo que los agentes de la sala pueden hacer. Las herramientas de riesgo alto conviene que pidan aprobación.</p>
      ${approvals.length ? `<section class="sf-section" aria-live="polite"><h3>Esperan tu aprobación <span class="sf-count">${approvals.length}</span></h3><ul class="sf-tools">${approvals.map(approvalItem).join('')}</ul></section>` : ''}
      <dl class="sf-legend">${Object.entries(riskLabels).map(([risk, label]) => `<div><dt><span class="sf-risk is-${risk}">${esc(tx(label))}</span></dt><dd>${esc(tx(riskHelp[risk]))}</dd></div>`).join('')}</dl>
      ${tools.length ? [...groups].map(([category, list]) => `<section class="sf-section"><h3>${esc(category)}</h3><ul class="sf-tools">${list.map((tool) => `<li class="sf-tool"><div class="sf-tool-copy"><div><strong>${esc(tool.name)}</strong> <span class="sf-risk is-${esc(tool.risk)}">${esc(tx(riskLabels[tool.risk] || tool.risk))}</span></div>${tool.description ? `<p>${esc(tool.description)}</p>` : ''}</div><div class="sf-tool-toggles"><label class="sf-switch"><input type="checkbox" data-sf-change="tool-enabled" data-id="${esc(tool.id)}" ${tool.enabled ? 'checked' : ''} ${editable ? '' : 'disabled'}><span>Activa</span></label><label class="sf-switch"><input type="checkbox" data-sf-change="tool-approval" data-id="${esc(tool.id)}" ${tool.requiresApproval ? 'checked' : ''} ${editable ? '' : 'disabled'}><span>Pide aprobación</span></label></div></li>`).join('')}</ul></section>`).join('') : notice('Sin herramientas', 'Todavía no hay herramientas registradas para esta sala.', 'wrench')}`;
  }

  async function changeTool(input) {
    const tool = view.tools.find((t) => t.id === input.dataset.id);
    if (!tool) return;
    const patch = input.dataset.sfChange === 'tool-enabled' ? { enabled: input.checked } : { requiresApproval: input.checked };
    input.disabled = true;
    try {
      const data = await ctx.api.api.put(`/rooms/${room().id}/tools/${encodeURIComponent(tool.id)}`, { enabled: tool.enabled, requiresApproval: tool.requiresApproval, ...patch });
      Object.assign(tool, patch, data?.tool || {});
      ctx.toast(`${tool.name}: ${'enabled' in patch ? (patch.enabled ? 'activada' : 'desactivada') : patch.requiresApproval ? 'pide aprobación' : 'no pide aprobación'}`);
    } catch (error) {
      input.checked = !input.checked;
      ctx.toast(error.message || 'No se pudo cambiar la herramienta.');
    } finally {
      input.disabled = false;
    }
  }

  // --- Agentes ---------------------------------------------------------------------

  const knowledgeRow = (item = {}, files = []) => {
    const kind = item.kind || 'text';
    return `<div class="sf-knowledge" data-id="${esc(item.id || '')}"><div class="sf-knowledge-head"><input type="text" name="k-title" aria-label="${esc(tx('agent.form.knowledgeTitle'))}" placeholder="${esc(tx('agent.form.title'))}" maxlength="200" value="${esc(item.title || '')}"><select name="k-kind" aria-label="${esc(tx('agent.form.kind'))}"><option value="text"${kind === 'text' ? ' selected' : ''}>${esc(tx('agent.form.text'))}</option><option value="url"${kind === 'url' ? ' selected' : ''}>${esc(tx('agent.form.link'))}</option><option value="file"${kind === 'file' ? ' selected' : ''}>${esc(tx('agent.form.driveFile'))}</option></select><button type="button" class="sf-icon-btn" data-sf="k-remove" aria-label="${esc(tx('agent.form.remove'))}">${icon('x', 14)}</button></div>
      <textarea name="k-content" rows="3" aria-label="${esc(tx('agent.form.content'))}" placeholder="${esc(tx('agent.form.contentHint'))}" ${kind === 'text' ? '' : 'hidden'}>${esc(item.content || '')}</textarea>
      <input type="url" name="k-url" aria-label="${esc(tx('agent.form.link'))}" placeholder="https://" value="${esc(item.url || '')}" ${kind === 'url' ? '' : 'hidden'}>
      <select name="k-file" aria-label="${esc(tx('agent.form.driveFile'))}" ${kind === 'file' ? '' : 'hidden'}><option value="">${esc(tx('agent.form.chooseFile'))}</option>${files.map((f) => `<option value="${esc(f.id)}"${f.id === item.fileId ? ' selected' : ''}>${esc(f.name)}</option>`).join('')}</select></div>`;
  };

  function agentsFromRoom() {
    return room().members.map((id) => ctx.M.people[id]).filter((p) => p?.type === 'agent');
  }

  async function renderAgents(body, alive) {
    const r = room();
    if (!ctx.live) {
      body.innerHTML = `<ul class="sf-rows">${agentsFromRoom().map((p) => `<li><div class="sf-row">${ctx.avatar(p.id, 30)}<span><strong>${esc(p.name)}</strong><small>${esc(p.role)}</small></span></div></li>`).join('')}</ul>${notice('La configuración vive en el servidor', offlineText, 'bot')}`;
      return;
    }
    if (view.agentId) {
      const [configRes, toolsRes, filesRes] = await Promise.all([
        ctx.api.api.get(`/rooms/${r.id}/agents/${view.agentId}/config`),
        ctx.api.api.get(`/rooms/${r.id}/tools`).catch(() => null),
        ctx.api.api.get(`/rooms/${r.id}/drive/files`).catch(() => ({ files: [] }))
      ]);
      if (!alive()) return;
      const config = configRes.config || configRes;
      const tools = toolsRes ? ctx.api.list(toolsRes, 'tools') : [];
      view.files = filesRes.files || [];
      const agent = person(view.agentId);
      const toolIds = new Set(config.toolIds || []);
      const editable = canEditRoom();
      const roomModel = configRes.sources?.model === 'room' ? config.model : '';
      body.innerHTML = `<button type="button" class="sf-back" data-sf="ag-back">${icon('chevron-left', 14)}${esc(tx('agent.form.back'))}</button>
        <form class="sf-form" data-sf-form="agent"><div class="sf-card sf-agent-card">${ctx.avatar(view.agentId, 40)}<div><h3 data-focus>${esc(agent.name)}</h3><p>${esc(agent.role || '')}</p></div></div>
        <label class="sf-field"><span>${esc(tx('agent.form.prompt'))}</span><textarea name="systemPrompt" rows="10" ${editable ? '' : 'readonly'}>${esc(config.systemPrompt || '')}</textarea></label>
        <div class="sf-grid-2"><label class="sf-field"><span>${esc(tx('agent.form.model'))} <small>${esc(tx('agent.form.optional'))}</small></span><input type="text" name="model" maxlength="120" value="${esc(roomModel)}" placeholder="${esc(tx('agent.form.modelHint'))}" ${editable ? '' : 'readonly'}></label>
        <label class="sf-field"><span>${esc(tx('agent.form.temperature'))} <output>${esc(config.temperature ?? 0.7)}</output></span><input type="range" name="temperature" min="0" max="2" step="0.1" value="${esc(config.temperature ?? 0.7)}" ${editable ? '' : 'disabled'}></label></div>
        <fieldset class="sf-field"><legend>${esc(tx('agent.form.knowledge'))}</legend><div class="sf-knowledge-list">${(config.knowledge || []).map((item) => knowledgeRow(item, view.files)).join('') || ''}</div>${editable ? `<button type="button" class="sf-btn sf-quiet" data-sf="k-add">${icon('plus', 14)}${esc(tx('agent.form.addKnowledge'))}</button>` : ''}</fieldset>
        <fieldset class="sf-field"><legend>${esc(tx('agent.form.tools'))}</legend>${tools.length ? `<div class="sf-checks">${tools.map((tool) => `<label class="sf-check"><input type="checkbox" name="toolIds" value="${esc(tool.id)}" ${toolIds.has(tool.id) ? 'checked' : ''} ${editable ? '' : 'disabled'}><span>${esc(tool.name)} <span class="sf-risk is-${esc(tool.risk)}">${esc(tx(riskLabels[tool.risk] || tool.risk))}</span></span></label>`).join('')}</div>` : `<p class="sf-muted">${[...toolIds].length ? esc([...toolIds].join(', ')) : esc(tx('agent.form.noTools'))}</p>`}</fieldset>
        <label class="sf-field"><span>${esc(tx('agent.form.memory'))} <small>${esc(tx('agent.form.memoryHint'))}</small></span><textarea name="preferences" rows="3" ${editable ? '' : 'readonly'}>${esc((config.memory?.preferences || []).join('\n'))}</textarea></label>
        <p class="sf-error" role="alert" hidden></p>
        ${editable ? `<div class="sf-actions sf-sticky"><button type="submit" class="sf-btn sf-primary">${icon('check', 14)}${esc(tx('agent.form.save'))}</button></div>` : ''}</form>`;
      view.toolsAvailable = Boolean(toolsRes);
      view.config = config;
      view.roomModel = roomModel;
      return;
    }
    let agents;
    let unavailable = false;
    try {
      const data = await ctx.api.api.get(`/rooms/${r.id}/agents`);
      agents = ctx.api.list(data, 'agents').map((item) => item.agent || item);
    } catch (error) {
      if (!error.unavailable) throw error;
      unavailable = true;
      agents = agentsFromRoom();
    }
    if (!alive()) return;
    body.innerHTML = `<p class="sf-muted" data-focus>${esc(tx('agent.form.intro'))}</p>
      <ul class="sf-rows">${agents.map((a) => `<li><button type="button" class="sf-row" data-sf="ag-open" data-id="${esc(a.id)}" ${unavailable ? 'disabled' : ''}>${ctx.avatar(a.id, 30)}<span><strong>${esc(a.name || person(a.id).name)}</strong><small>${esc(a.role || person(a.id).role || '')}</small></span>${unavailable ? '' : icon('chevron-right', 14)}</button></li>`).join('') || `<li class="sf-muted">${esc(tx('agent.form.none'))}</li>`}</ul>
      ${unavailable ? notice('Configuración no disponible todavía', 'El runtime de agentes todavía no expone la configuración en este servidor.', 'clock') : ''}`;
  }

  async function saveAgent(form) {
    const data = new FormData(form);
    const knowledge = [...form.querySelectorAll('.sf-knowledge')].map((row) => {
      const kind = row.querySelector('[name=k-kind]').value;
      const item = { title: row.querySelector('[name=k-title]').value.trim(), kind };
      if (row.dataset.id) item.id = row.dataset.id;
      if (kind === 'text') item.content = row.querySelector('[name=k-content]').value;
      if (kind === 'url') item.url = row.querySelector('[name=k-url]').value.trim();
      if (kind === 'file') item.fileId = row.querySelector('[name=k-file]').value;
      return item;
    }).filter((item) => item.title);
    const next = {
      systemPrompt: String(data.get('systemPrompt') || ''),
      temperature: Number(data.get('temperature')),
      knowledge,
      memory: { ...(view.config.memory || {}), preferences: lines(data.get('preferences')) },
      toolIds: view.toolsAvailable ? data.getAll('toolIds').map(String) : (view.config.toolIds || [])
    };
    const payload = Object.fromEntries(Object.entries(next).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(view.config[key])));
    const roomModel = String(data.get('model') || '').trim();
    if (roomModel !== view.roomModel) payload.model = roomModel || null;
    const error = form.querySelector('.sf-error');
    if (!Object.keys(payload).length) { error.hidden = true; ctx.toast(tx('agent.form.noChanges')); return; }
    const submit = form.querySelector('[type=submit]');
    submit.disabled = true;
    try {
      const res = await ctx.api.api.put(`/rooms/${room().id}/agents/${view.agentId}/config`, payload);
      view.config = res?.config || res || { ...view.config, ...next };
      view.roomModel = roomModel;
      error.hidden = true;
      ctx.toast(tx('agent.form.saved'));
    } catch (issue) {
      error.hidden = false;
      error.textContent = issue.message;
    } finally {
      submit.disabled = false;
    }
  }

  // --- Drive -----------------------------------------------------------------------

  async function renderDrive(body, alive) {
    const r = room();
    if (!ctx.live) {
      const files = r.messages.filter((m) => m.attachment);
      body.innerHTML = `${files.length ? `<ul class="sf-files">${files.map((m) => `<li class="sf-file"><span class="file-icon">${icon(m.attachment.type?.startsWith('image/') ? 'image' : 'paperclip', 16)}</span><div class="sf-file-copy"><strong>${esc(m.attachment.name)}</strong><small>${esc(fmtSize(m.attachment.size || 0))} · ${esc(person(m.author).name)}</small></div><div class="sf-file-actions"><button type="button" class="sf-btn" data-sf="local-open" data-id="${esc(m.id)}">Abrir</button></div></li>`).join('')}</ul>` : '<p class="sf-muted">Todavía no hay archivos en esta sala.</p>'}${notice('Drive compartido', 'En la demo local sólo ves lo que adjuntaste en este navegador. ' + offlineText, 'hard-drive')}`;
      return;
    }
    const query = view.folder !== undefined && view.folder !== null ? `?folder=${encodeURIComponent(view.folder)}` : '';
    const data = await ctx.api.api.get(`/rooms/${r.id}/drive/files${query}`);
    if (!alive()) return;
    view.files = data.files;
    view.folders = data.folders;
    const canWrite = ['owner', 'editor'].includes(r.myRole);
    const mine = (file) => file.uploadedBy.id === ctx.M.currentUser || r.myRole === 'owner';
    body.innerHTML = `${canWrite ? `<div class="sf-drop" data-sf-drop><div>${icon('upload', 20)}<p><strong>Arrastrá archivos acá</strong> o elegilos desde tu equipo.</p></div><div class="sf-upload-row"><label class="sf-field sf-inline"><span>Carpeta</span><input type="text" name="folder" list="sf-folders" maxlength="200" placeholder="Raíz" value="${esc(view.uploadFolder || '')}"></label><label class="sf-btn sf-primary sf-file-pick">${icon('upload', 14)}Subir archivos<input type="file" multiple data-sf-change="drive-upload" class="sf-visually-hidden"></label></div><datalist id="sf-folders">${data.folders.map((f) => `<option value="${esc(f.folder)}">`).join('')}</datalist><p class="sf-muted sf-small" role="status" data-upload-status></p></div>` : ''}
      ${data.folders.length > 1 || data.folders.some((f) => f.folder) ? `<div class="sf-folders" role="group" aria-label="Filtrar por carpeta"><button type="button" class="sf-chip-btn" data-sf="drive-folder" data-id="" aria-pressed="${view.folder === undefined || view.folder === null}">Todas</button>${data.folders.map((f) => `<button type="button" class="sf-chip-btn" data-sf="drive-folder" data-id="${esc(f.folder)}" data-has="1" aria-pressed="${view.folder === f.folder}">${icon('folder', 12)}${esc(f.folder || 'Raíz')} <span>${f.count}</span></button>`).join('')}</div>` : ''}
      <h3 class="sf-visually-hidden" data-focus>Archivos</h3>
      ${data.files.length ? `<ul class="sf-files">${data.files.map((file) => `<li class="sf-file"><span class="file-icon">${icon(file.mime.startsWith('image/') ? 'image' : 'paperclip', 16)}</span><div class="sf-file-copy"><strong>${esc(file.name)}</strong><small>${esc(fmtSize(file.size))} · ${esc(person(file.uploadedBy.id).name)} · ${esc(fmtDate(file.createdAt))}${file.folder ? ' · ' + esc(file.folder) : ''}${file.messageId ? ' · en el chat' : ''}</small></div><div class="sf-file-actions"><button type="button" class="sf-icon-btn" data-sf="drive-open" data-id="${esc(file.id)}" aria-label="Abrir ${esc(file.name)}" title="Abrir">${icon('maximize-2', 14)}</button><button type="button" class="sf-icon-btn" data-sf="drive-download" data-id="${esc(file.id)}" aria-label="Descargar ${esc(file.name)}" title="Descargar">${icon('download', 14)}</button>${canWrite ? `<button type="button" class="sf-icon-btn" data-sf="drive-share" data-id="${esc(file.id)}" aria-label="Compartir ${esc(file.name)} en el chat" title="Compartir en el chat">${icon('share', 14)}</button>` : ''}${canWrite && mine(file) ? `<button type="button" class="sf-icon-btn is-danger" data-sf="drive-delete" data-id="${esc(file.id)}" aria-label="Borrar ${esc(file.name)}" title="Borrar">${icon('trash', 14)}</button>` : ''}</div></li>`).join('')}</ul>` : '<p class="sf-muted">Todavía no hay archivos en esta carpeta.</p>'}`;
  }

  async function uploadFiles(files) {
    const status = $body().querySelector('[data-upload-status]');
    const folder = $body().querySelector('input[name=folder]')?.value.trim() || '';
    view.uploadFolder = folder;
    let done = 0;
    for (const file of files) {
      if (status) status.textContent = `Subiendo ${file.name} (${done + 1} de ${files.length})…`;
      try { await ctx.M.uploadFile(room().id, file, folder); done += 1; }
      catch (error) { ctx.toast(`${file.name}: ${error.message}`); }
    }
    if (done) ctx.toast(done === 1 ? 'Archivo subido' : `${done} archivos subidos`);
    load();
  }

  async function driveAction(action, button) {
    const r = room();
    const file = view.files?.find((f) => f.id === button.dataset.id);
    if (!file) return;
    if (action === 'drive-open') ctx.openFile(file);
    if (action === 'drive-download') {
      await guarded(button, async () => {
        const url = await ctx.M.fileUrl(r.id, file.id, 'attachment');
        const link = document.createElement('a');
        link.href = url; link.download = file.name; link.rel = 'noopener';
        document.body.append(link); link.click(); link.remove();
      });
    }
    if (action === 'drive-share') {
      const done = await guarded(button, () => ctx.api.api.post(`/rooms/${r.id}/drive/files/${file.id}/share`, { idempotencyKey: uid(), text: '' }));
      if (done) ctx.toast('Compartido en la conversación');
    }
    if (action === 'drive-delete') {
      if (!window.confirm(`¿Borrar «${file.name}» del Drive de la sala?`)) return;
      const done = await guarded(button, () => ctx.api.api.del(`/rooms/${r.id}/drive/files/${file.id}`));
      if (done !== undefined) { ctx.toast('Archivo borrado'); load(); }
    }
  }

  async function renderWorkspace(body, alive) {
    const r = room();
    const workspace = window.AgoraWorkspace;
    const base = '/rooms/' + encodeURIComponent(r.id);
    body.replaceChildren();
    const append = (parent, tag, text) => {
      const el = document.createElement(tag);
      el.textContent = text;
      parent.append(el);
      return el;
    };
    const section = title => {
      const el = append(body, 'section', '');
      el.className = 'sf-section';
      append(el, 'h3', title);
      return el;
    };
    const button = (parent, label, action, disabled = false) => {
      const el = append(parent, 'button', label);
      el.type = 'button';
      el.className = 'sf-btn';
      el.disabled = disabled;
      el.onclick = () => guarded(el, action);
      return el;
    };

    const wsTabs = append(body, 'div', '');
    wsTabs.className = 'sf-ws-tabs';
    wsTabs.setAttribute('role', 'group');
    wsTabs.setAttribute('aria-label', menuText('nav.project'));
    const active = view.tab || 'projects';
    const tabBtn = (id, label) => {
      const b = append(wsTabs, 'button', label);
      b.type = 'button';
      b.className = 'sf-ws-tab' + (active === id ? ' is-active' : '');
      b.setAttribute('aria-pressed', String(active === id));
      b.onclick = () => {
        if (active === id) return;
        view.tab = id;
        load();
        body.querySelector('.is-active')?.focus();
      };
    };
    tabBtn('projects', menuText('nav.project'));
    tabBtn('dev', local('Desarrollo', 'Development'));
    if (active === 'dev') {
      const devSec = section(local('Estado de desarrollo', 'Development status'));
      const info = append(devSec, 'p', local('Cargando ramas, CI y despliegues…', 'Loading branches, CI and deployments…'));
      info.className = 'sf-muted';
      const dev = ctx.live ? await ctx.api.api.get(base + '/dev-status').catch(() => null) : null;
      if (!alive()) return;
      info.remove();
      if (!dev) {
        button(devSec, local('Reintentar', 'Retry'), load);
        append(devSec, 'p', local('No pudimos consultar el estado de desarrollo de esta sala.', 'Could not load development status for this room.')).className = 'sf-muted';
        return;
      }
      const head = append(devSec, 'div', '');
      head.className = 'sf-dev-head';
      append(head, 'span', dev.repo ? 'Repo: ' + dev.repo : local('Sin repositorio configurado', 'No repository configured'));
      button(head, local('Actualizar', 'Refresh'), load);
      if (!dev.configured) {
        append(devSec, 'p', local('Configurá el repositorio de la sala y GITHUB_TOKEN en el servidor para ver ramas y CI.', 'Configure the room repository and GITHUB_TOKEN on the server to see branches and CI.')).className = 'sf-muted';
      } else {
        const ciLabel = { passing: 'CI OK', failing: local('CI Falló', 'CI failed'), pending: local('CI Pendiente', 'CI pending'), none: local('Sin checks', 'No checks') };
        const brSec = section(local('Ramas y CI (', 'Branches and CI (') + dev.branches.length + ')');
        if (!dev.branches.length) append(brSec, 'p', local('Sin ramas detectadas.', 'No branches found.')).className = 'sf-muted';
        for (const b of dev.branches) {
          const row = append(brSec, 'div', '');
          row.className = 'sf-dev-row';
          append(row, 'span', b.name + (b.protected ? ' 🔒' : '')).className = 'sf-dev-name';
          append(row, 'code', b.sha).className = 'sf-dev-sha';
          const pill = append(row, 'span', ciLabel[b.ci] || b.ci);
          pill.className = 'sf-ci-pill is-' + b.ci;
        }
        const prSec = section(local('Pull Requests abiertos (', 'Open pull requests (') + dev.pulls.length + ')');
        if (!dev.pulls.length) append(prSec, 'p', local('No hay PRs abiertos.', 'No open pull requests.')).className = 'sf-muted';
        for (const p of dev.pulls) {
          const row = append(prSec, 'div', '');
          row.className = 'sf-dev-row';
          const link = append(row, 'a', '#' + p.number + ' ' + p.title);
          link.href = p.url;
          link.target = '_blank';
          link.rel = 'noopener';
          append(row, 'span', p.head + ' → ' + p.base + ' · ' + p.author).className = 'sf-muted';
        }
      }
      const depSec = section(local('Últimos despliegues (', 'Recent deployments (') + (dev.deploys || []).length + ')');
      if (!(dev.deploys || []).length) append(depSec, 'p', local('Sin despliegues registrados aún.', 'No deployments recorded yet.')).className = 'sf-muted';
      for (const d of (dev.deploys || [])) {
        const row = append(depSec, 'div', '');
        row.className = 'sf-dev-row';
        const ok = d.status === 'ok';
        const pill = append(row, 'span', ok ? 'OK' : d.status);
        pill.className = 'sf-ci-pill ' + (ok ? 'is-passing' : d.status === 'pending_approval' ? 'is-pending' : 'is-failing');
        append(row, 'span', new Date(d.created_at).toLocaleString() + (d.error_code ? ' · ' + d.error_code : '')).className = 'sf-muted';
      }
      return;
    }

    const { tasks, decisions } = workspace.extractMinutes(r.messages || []);
    const [directory, artifacts, workflows] = ctx.live ? await Promise.all([
      ctx.api.api.get('/spaces/current/directory'),
      ctx.api.api.get(base + '/artifacts'),
      ctx.api.api.get(base + '/workflows')
    ]).catch(() => []) : [{ people: [] }, { artifacts: [] }, { workflows: [] }];
    if (!alive()) return;
    if (!directory || !artifacts || !workflows) {
      append(body, 'p', local('No se pudieron cargar los proyectos.', 'Could not load projects.')).role = 'alert';
      button(body, local('Reintentar', 'Retry'), load);
      return;
    }
    const desk = r.extra && r.extra.desk && r.extra.desk.project ? r.extra.desk : null;
    if (desk) {
      const owners = section(local('Responsables', 'Owners'));
      append(owners, 'p', `Proyecto: ${desk.project.title}. Seguimiento: ${desk.project.coordinator.name}.`);
      if (!desk.tasks.length) append(owners, 'p', 'Todavía no hay tareas con responsable.');
      for (const task of desk.tasks) {
        const row = append(owners, 'p', '');
        row.textContent = `${task.title} — ${task.status}. A cargo de ${task.owner ? task.owner.name : 'nadie todavía'}.`;
      }
    }

    const minutes = section(local('Acta de la conversación', 'Conversation minutes'));
    append(minutes, 'p', 'Ágora toma las líneas del chat que empiezan con «Tarea:», «Acción:», «Acuerdo:» o «Decisión:». Revisá el borrador antes de guardar.');
    const draft = [
      ...decisions.map(item => ({ ...item, label: 'Decisión' })),
      ...tasks.map(item => ({ ...item, label: 'Tarea' }))
    ];
    const draftKey = draft.map(item => item.messageId + ' ' + item.text).join('\n');
    if (draft.length) {
      const input = append(minutes, 'textarea', '');
      input.className = 'sf-project-draft';
      input.setAttribute('aria-label', 'Borrador del acta');
      input.rows = 6;
      input.value = draft.map(item => `${item.label}: ${item.text} [mensaje ${item.messageId}]`).join('\n');
      button(minutes, view.savedMinutes === draftKey ? 'Acta guardada' : 'Guardar acta versionada', async () => {
        const points = input.value.split('\n').map(line => line.trim()).filter(Boolean);
        if (!points.length || points.length > 200 || points.some(line => line.length > 1000)) {
          throw new Error('Escribí entre 1 y 200 líneas de hasta 1000 caracteres.');
        }
        const sourceMessageIds = [...new Set(draft.map(item => item.messageId))];
        await ctx.api.api.post(base + '/artifacts', {
          type: 'document', title: 'Acta de reunión', note: 'Acta de la conversación',
          content: { name: 'Acta de reunión', headline: 'Acuerdos y tareas', points, sourceMessageIds }
        });
        if (alive()) {
          view.savedMinutes = draftKey;
          ctx.toast('Acta guardada. La vas a encontrar en Entregables.');
          await load();
        }
      }, !ctx.live || !canEditRoom() || view.savedMinutes === draftKey);
    } else {
      append(minutes, 'p', 'Todavía no hay tareas ni acuerdos registrados en el chat.');
    }
    if (!ctx.live) return;

    const people = section('Especialistas');
    const search = append(people, 'input', '');
    search.type = 'search';
    search.placeholder = 'Buscar por nombre o función';
    search.setAttribute('aria-label', 'Buscar especialistas');
    const list = append(people, 'div', '');
    const currentMembers = new Set(r.members);
    function showPeople() {
      list.replaceChildren();
      const matches = workspace.filterPeople(directory.people || [], search.value);
      if (!matches.length) append(list, 'p', 'No encontramos especialistas.');
      for (const person of matches) {
        const row = append(list, 'div', '');
        row.className = 'sf-card sf-project-person';
        append(row, 'strong', [person.name, person.role].filter(Boolean).join(' · '));
        if (currentMembers.has(person.id)) append(row, 'small', 'En la sala');
        else button(row, 'Convocar', async () => {
          await ctx.api.api.post(base + '/members', { members: [{ type: 'agent', id: person.id }] });
          currentMembers.add(person.id);
          if (alive()) showPeople();
        }, !canEditRoom());
      }
    }
    search.oninput = showPeople;
    showPeople();

    const deliverables = section('Entregables');
    if (!artifacts.artifacts?.length) append(deliverables, 'p', 'Todavía no hay entregables.');
    for (const artifact of artifacts.artifacts || []) {
      const details = append(deliverables, 'details', '');
      details.className = 'sf-card';
      append(details, 'summary', [artifact.title, artifact.currentRevision?.label].filter(Boolean).join(' · '));
      append(details, 'pre', workspace.describe(artifact.currentRevision?.content)).className = 'sf-project-content';
    }

    const flows = section('Workflows disponibles');
    if (!workflows.workflows?.length) append(flows, 'p', 'Todavía no hay workflows en esta sala.');
    for (const workflow of workflows.workflows || []) {
      const row = append(flows, 'div', '');
      row.className = 'sf-card sf-project-person';
      append(row, 'strong', workflow.name);
      button(row, 'Ver workflow', () => open('workflows', null, { workflowId: workflow.id }));
    }
  }

  function waText(key, es, en) {
    const value = tx(key);
    if (value !== key) return value;
    return document.documentElement.lang === 'en' ? en : es;
  }

  function waStamp(link, messages) {
    const known = messages.reduce((count, message) => count + (message.phone ? 1 : 0) + (message.name ? 1 : 0), 0);
    return `${link.status || 'disconnected'}:${link.code || ''}:${messages.length}:${messages.at(-1)?.id || ''}:${known}`;
  }

  function waWhen(iso) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleString(undefined, { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  }

  async function renderWhatsapp(body, alive) {
    if (!ctx.live) {
      body.innerHTML = notice(tx('nav.whatsapp'), offlineText, 'messages-square');
      return;
    }
    const [link, data, leadData] = await Promise.all([
      ctx.api.api.get(`/rooms/${room().id}/whatsapp/link`),
      ctx.api.api.get(`/rooms/${room().id}/whatsapp`),
      ctx.api.api.get(`/rooms/${room().id}/whatsapp/leads`).catch(() => ({ leads: [] }))
    ]);
    if (!alive()) return;
    const messages = data.messages || [];
    const leads = leadData.leads || [];
    const leadByPhone = new Map(leads.map((lead) => [lead.phone, lead]));
    const threads = new Map();
    for (const message of messages) {
      const current = threads.get(message.contactKey) || { key: message.contactKey, name: '', phone: '', course: '', messages: [] };
      current.messages.push(message);
      if (message.name) current.name = message.name;
      if (message.phone) current.phone = message.phone;
      threads.set(message.contactKey, current);
    }
    for (const conversation of threads.values()) {
      const lead = leadByPhone.get(conversation.phone);
      if (lead?.name && !conversation.name) conversation.name = lead.name;
      if (lead?.course) conversation.course = lead.course;
    }
    const conversations = [...threads.values()].sort((a, b) => String(a.messages.at(-1)?.createdAt || '').localeCompare(String(b.messages.at(-1)?.createdAt || '')) * -1);
    const narrow = window.matchMedia('(max-width: 800px)').matches;
    const selectedKey = threads.has(view.waContact) ? view.waContact : (narrow ? '' : conversations[0]?.key || '');
    if (selectedKey) view.waContact = selectedKey;
    const selected = selectedKey ? threads.get(selectedKey) : null;
    const status = link.status || 'disconnected';
    const stamp = `${waStamp(link, messages)}:${leads.filter((lead) => lead.status === 'pending').length}:${leads.length}`;
    const statusText = tx(status === 'connected' ? 'wa.connected' : status === 'starting' ? 'wa.starting' : 'wa.disconnected');
    const unnamed = waText('wa.unnamed', 'Sin nombre', 'No name');
    const noNumber = waText('wa.noNumber', 'Sin número', 'No number');
    const pairForm = status === 'connected' ? '' : `<form class="sf-form" data-sf-form="wa-pair"><label class="sf-field"><span>${esc(tx('wa.phone'))}</span><input name="phone" required inputmode="tel" maxlength="20" placeholder="34600000000" autocomplete="tel"></label><button class="sf-btn sf-primary" type="submit">${esc(tx('wa.pair'))}</button></form>${link.code ? `<p class="wa-code">${esc(link.code)}</p><p class="sf-muted">${esc(tx('wa.pairHelp'))}</p>` : ''}`;
    const list = conversations.map((conversation) => {
      const last = conversation.messages.at(-1);
      const name = conversation.name || unnamed;
      const phone = conversation.phone ? `+${conversation.phone}` : noNumber;
      return `<button type="button" class="wa-item" data-sf="wa-open" data-id="${esc(conversation.key)}" aria-current="${conversation.key === selectedKey}">
        <span class="wa-top"><strong>${esc(name)}</strong><small>${esc(waWhen(last?.createdAt))}</small></span>
        <small>${esc(phone)}</small>
        <span class="wa-preview">${esc(last?.text || '')}</span>
      </button>`;
    }).join('') || `<p class="sf-muted">${esc(tx('wa.empty'))}</p>`;
    const canAnswer = Boolean(selected?.messages.some((message) => message.direction === 'in'));
    const replyForm = canAnswer ? `<form class="sf-form" data-sf-form="wa-reply"><input type="hidden" name="contactKey" value="${esc(selected.key)}"><label class="sf-field"><span>${esc(tx('wa.reply'))}</span><textarea name="text" required rows="2" maxlength="1000"></textarea></label><button class="sf-btn sf-primary" type="submit">${esc(tx('wa.send'))}</button></form>` : '';
    const thread = selected ? `<header class="wa-thread-head"><button type="button" class="sf-btn wa-back" data-sf="wa-back">${esc(waText('wa.back', 'Volver', 'Back'))}</button><strong>${esc(selected.name || unnamed)}</strong><span>${esc(selected.phone ? `+${selected.phone}` : noNumber)}</span></header><div class="wa-bubbles">${selected.messages.map((message) => `<div class="wa-bubble ${message.direction === 'in' ? 'in' : 'out'}">${esc(message.text)}<time>${esc(waWhen(message.createdAt))}</time></div>`).join('')}</div>${replyForm}` : `<p class="sf-muted wa-empty">${esc(waText('wa.choose', 'Elige una conversación.', 'Choose a conversation.'))}</p>`;
    const person = selected ? `<aside class="wa-person"><strong>${esc(selected.name || unnamed)}</strong><span>${esc(selected.phone ? `+${selected.phone}` : noNumber)}</span>${selected.course ? `<small>${esc(waText('wa.course', 'Curso de interés', 'Course of interest'))}</small><span>${esc(selected.course)}</span>` : ''}</aside>` : '<aside class="wa-person"></aside>';
    const pending = leads.filter((lead) => lead.status === 'pending').length;
    const reactivate = status === 'connected' ? `<details class="wa-reactivate"><summary>${esc(waText('wa.reactivate', 'Reactivar leads', 'Reactivate leads'))}${pending ? ` · ${pending}` : ''}</summary><form class="sf-form" data-sf-form="wa-reactivate"><p class="sf-muted">${esc(waText('wa.reactivateHelp', 'Una línea por persona: teléfono, nombre y curso de interés. En el mensaje puedes usar {nombre} y {curso}.', 'One line per person: phone, name and course of interest. In the message you can use {nombre} and {curso}.'))}</p><label class="sf-field"><span>${esc(waText('wa.reactivateList', 'Lista', 'List'))}</span><textarea name="list" required rows="5" maxlength="20000" placeholder="34600000000, Ana Ruiz, Diseño de interiores"></textarea></label><label class="sf-field"><span>${esc(waText('wa.reactivateMessage', 'Mensaje', 'Message'))}</span><textarea name="text" required rows="3" maxlength="1000" placeholder="Hola {nombre}, te escribo por el curso de {curso}. Si quieres retomarlo, responde a este mensaje."></textarea></label><button class="sf-btn sf-primary" type="submit">${esc(waText('wa.reactivateSend', 'Enviar reactivación', 'Send reactivation'))}</button></form></details>` : '';
    body.innerHTML = `<p class="sf-muted" data-focus data-wa-stamp="${esc(stamp)}">${esc(link.detail || statusText)}</p>
      ${pairForm}
      <div class="sf-actions">${status === 'connected' ? `<button type="button" class="sf-btn" data-sf="wa-disconnect">${esc(tx('wa.disconnect'))}</button>` : ''}</div>
      ${reactivate}
      <div class="wa-inbox"${selected ? ' data-open="true"' : ''}>
        <div class="wa-list" aria-label="${esc(waText('wa.conversations', 'Conversaciones', 'Conversations'))}">${list}</div>
        <section class="wa-chat">${thread}</section>
        ${person}
      </div>`;
    const bubbles = body.querySelector('.wa-bubbles');
    if (bubbles) bubbles.scrollTop = bubbles.scrollHeight;
  }

  function armWhatsappWatch() {
    clearInterval(waWatch);
    waWatch = 0;
    if (panel !== 'whatsapp') return;
    waWatch = setInterval(async () => {
      if (panel !== 'whatsapp' || !drawer?.open || !ctx?.live) return;
      const drafting = drawer.querySelector('[data-sf-form="wa-reply"], [data-sf-form="wa-pair"], [data-sf-form="wa-reactivate"]');
      if (drafting && drafting.contains(document.activeElement)) return;
      const current = drawer.querySelector('[data-wa-stamp]')?.dataset.waStamp;
      try {
        const [link, data, leadData] = await Promise.all([
          ctx.api.api.get(`/rooms/${room().id}/whatsapp/link`),
          ctx.api.api.get(`/rooms/${room().id}/whatsapp`),
          ctx.api.api.get(`/rooms/${room().id}/whatsapp/leads`).catch(() => ({ leads: [] }))
        ]);
        const messages = data.messages || [];
        const leads = leadData.leads || [];
        const stamp = `${waStamp(link, messages)}:${leads.filter((lead) => lead.status === 'pending').length}:${leads.length}`;
        if (stamp !== current) load();
      } catch { /* el siguiente ciclo reintenta */ }
    }, 3000);
  }

  async function saveWhatsapp(form, kind) {
    const data = new FormData(form);
    const path = kind === 'in' ? 'inbound' : kind === 'pair' ? 'pair' : 'reply';
    const text = String(data.get('text') || '');
    const keys = kind === 'reply' ? data.getAll('contactKey').map(String).filter(Boolean) : [];
    if (kind === 'reply' && !keys.length) {
      ctx.toast(tx('wa.replyTo'));
      return;
    }
    const body = kind === 'pair'
      ? { phone: String(data.get('phone') || '') }
      : kind === 'in'
        ? { from: String(data.get('from') || ''), name: String(data.get('name') || ''), text }
        : null;
    try {
      if (kind === 'reply') {
        for (const contactKey of keys) await ctx.api.api.post(`/rooms/${room().id}/whatsapp/reply`, { contactKey, text });
      } else if (kind === 'reactivate') {
        const result = await ctx.api.api.post(`/rooms/${room().id}/whatsapp/reactivate`, { list: String(data.get('list') || ''), text });
        const queued = waText('wa.reactivateQueued', 'Quedaron {n} mensajes en la cola. Salen de a uno.', '{n} messages are queued. They go out one by one.');
        ctx.toast(queued.replace('{n}', String(result.queued ?? 0)));
      } else {
        await ctx.api.api.post(`/rooms/${room().id}/whatsapp/${path}`, body);
      }
      if (kind !== 'pair' && kind !== 'reactivate') ctx.toast(tx(kind === 'in' ? 'wa.received' : 'wa.sent'));
      load();
    } catch (error) {
      ctx.toast(error.message || tx('wa.empty'));
    }
  }

  async function renderGhl(body, alive) {
    if (!ctx.live) { body.innerHTML = notice('GoHighLevel', offlineText, 'users'); return; }
    const base = '/rooms/' + room().id + '/ghl';
    const { account, cards } = await ctx.api.api.get(base);
    if (!alive()) return;
    const labels = { pending:'Pendiente', expired:'Vencida', cancelled:'Cancelada', unknown:'Por confirmar en GHL', created:'Contacto creado', matched:'Coincidencia confirmada en GHL', failed:'Falló' };
    const button = (label, action) => `<button class="sf-btn" type="submit" value="${action}">${label}</button>`;
    body.innerHTML = `<section class="sf-section"><h3>Subcuenta de la empresa</h3><p>${account ? esc(account.location_id) + ' · Verificada ' + esc(fmtDate(account.checked_at)) : 'Sin conectar'}</p>
      ${account?.issue ? '<p role="alert">'+esc(account.issue)+'</p>' : ''}
      ${ctx.M.me?.orgRole === 'admin' ? `<details><summary>Configurar conexión</summary><form data-ghl="connect"><label>ID de subcuenta <input name="locationId" required></label><label>Token privado <input type="password" name="token" autocomplete="new-password" required></label>${button('Verificar y conectar','connect')}</form>
      ${account ? '<form data-ghl="disconnect">'+button('Desconectar empresa','disconnect')+'</form>' : ''}</details>` : ''}</section>
      ${account && canEditRoom() ? `<section class="sf-section"><h3>Preparar alta de contacto</h3><form data-ghl="prepare"><label>Nombre <input name="name" maxlength="160" required></label><label>Correo <input type="email" name="email" required></label>${button('Preparar propuesta','prepare')}</form><small>La propuesta queda en la sala. Al aprobarla se comparte con GHL.</small></section>` : ''}
      <section class="sf-section"><h3>Propuestas de la sala</h3>${cards.map(card => `<article><strong>${esc(card.name)}</strong><p>${esc(card.email)} · GHL ${esc(card.location_id)}</p><p>${esc(labels[card.status] || card.status)} ${esc(card.external_id || '')}</p>
      ${card.issue ? '<p>'+esc(card.issue)+'</p>' : ''}${card.status === 'unknown' && canEditRoom() ? `<form data-ghl="reconcile" data-id="${esc(card.id)}">${button('Consultar resultado','reconcile')}</form>` : ''}${card.status === 'pending' && canEditRoom() ? `<form data-ghl="decide" data-id="${esc(card.id)}">${button('Aprobar alta','approve')} ${button('Cancelar','cancel')}</form>` : ''}</article>`).join('') || '<p>Todavía no hay propuestas.</p>'}</section>`;
    for (const form of body.querySelectorAll('form[data-ghl]')) form.onsubmit = async event => {
      event.preventDefault();
      event.stopPropagation();
      if (form.dataset.busy) return;
      form.dataset.busy = '1';
      const data = Object.fromEntries(new FormData(form));
      const kind = form.dataset.ghl;
      const path = kind === 'prepare' ? base+'/contacts' : kind === 'reconcile' ? base+'/contacts/'+form.dataset.id+'/reconcile' : kind === 'decide' ? base+'/contacts/'+form.dataset.id+'/decision' : '/ghl/'+kind;
      await guarded(event.submitter, () => ctx.api.api.post(path, kind === 'decide' ? {approve:event.submitter?.value === 'approve'} : data));
      delete form.dataset.busy;
      if (alive()) await load();
    };
  }
  async function renderAws(body, alive) {
    if (!ctx.live) { body.innerHTML = notice('AWS', offlineText, 'cloud'); return; }
    const r = room();
    const base = '/rooms/' + r.id + '/aws';
    const [view, agentsResponse, approvalsResponse] = await Promise.all([
      ctx.api.api.get(base),
      ctx.api.api.get('/rooms/' + r.id + '/agents').catch(() => ({ agents: [] })),
      ctx.api.api.get('/rooms/' + r.id + '/approvals?status=pending').catch(() => ({ approvals: [] }))
    ]);
    if (!alive()) return;
    const labels = { s3: 'S3', opensearch: 'OpenSearch', bedrock: 'Bedrock', apigw: 'API Gateway', lambda: 'Lambda', sagemaker: 'SageMaker', dynamodb: 'DynamoDB' };
    const services = Object.keys(labels);
    const current = view.connections.find(connection => connection.grant);
    // Una concesión sin servicios todavía no dice nada: mostramos los siete marcados.
    const grantedServices = current?.grant?.services?.length ? current.grant.services : services;
    const agents = agentsResponse.agents || [];
    const approvals = approvalsResponse.approvals || [];
    const runLabels = { queued: 'En cola', running: 'En curso', succeeded: 'Completada', partial: 'Completada con un aviso', failed: 'Falló' };
    const runBlock = run => {
      const result = run.result || {};
      const steps = (run.steps || []).map(step => `<li>${esc(labels[step.service] || step.service)} · ${esc(step.status === 'ok' ? 'listo' : 'error')} · ${esc(step.summary)}</li>`).join('');
      const score = result.score === undefined ? '' : `<p>Puntaje ${result.score === null ? 'sin puntaje' : esc(Number(result.score).toFixed(2))} · Registro ${esc(String(result.record?.status || 'sin registro'))} · Referencias ${esc(String((result.normalized?.references || []).length))}</p>`;
      return `<article class="sf-run"><header><strong>${esc(runLabels[run.status] || run.status)}</strong> <small>${esc(fmtDate(run.createdAt))} · ${esc(run.correlationId.slice(0, 12))}</small></header>
        <details><summary>Pasos y trazabilidad</summary><ul>${steps}</ul></details>
        ${result.draft?.text ? `<p>${esc(result.draft.text)}</p>` : ''}
        ${score}
        ${result.warnings?.length ? `<p role="alert">${esc(result.warnings.join(' '))}</p>` : ''}
        ${run.error ? `<p role="alert">${esc(run.error.message)}</p>` : ''}</article>`;
    };
    let auditMarkup = '';
    const last = view.runs.find(run => run.status === 'succeeded' || run.status === 'partial' || run.status === 'failed');
    if (last) {
      const detail = await ctx.api.api.get(`/rooms/${r.id}/aws/runs/${last.id}`).catch(() => null);
      if (!alive()) return;
      const entries = detail?.audit || [];
      if (entries.length) {
        auditMarkup = `<section class="sf-section"><h3>Trazabilidad de la última corrida</h3><ul>${entries.map(entry => `<li>${esc(entry.service)} · ${esc(entry.operation)} · ${esc(entry.status === 'ok' ? 'listo' : 'error')} · ${esc(String(entry.latencyMs))} ms</li>`).join('')}</ul><small>Correlación ${esc(last.correlationId)}</small></section>`;
      }
    }
    body.innerHTML = `<section class="sf-section"><h3>Devolución sobre una simulación clínica</h3>
      <p>El agente lee el escenario de S3, busca la rúbrica en OpenSearch, redacta con Bedrock, normaliza por API Gateway y Lambda, puntúa con SageMaker y guarda el resultado en DynamoDB. Datos sintéticos y credenciales temporales del rol de Ágora.</p>
      ${current ? `<p>Conexión ${esc(current.name)} · ${esc(current.region)} · ${current.enabled ? 'habilitada' : 'deshabilitada'}${current.grant ? ' · servicios asignados: ' + esc(current.grant.services.map(id => labels[id] || id).join(', ') || 'ninguno') : ''}</p>` : '<p>Esta sala todavía no tiene una cuenta de AWS asignada.</p>'}
      ${current && canEditRoom() ? `<button class="sf-btn sf-primary" type="button" data-sf="aws-run" data-connection="${esc(current.id)}"${current.enabled ? '' : ' disabled'}>Preparar devolución de simulación</button>` : ''}
      ${ctx.M.me?.orgRole === 'admin' ? '<p><small>El alta, las políticas IAM y la prueba de conexión están en Administración → AWS.</small></p>' : ''}
    </section>
    ${approvals.length ? `<section class="sf-section"><h3>Aprobaciones pendientes</h3>${approvals.map(approval => `<article><strong>${esc(approval.toolName)}</strong><p>Pide ${esc(approval.toolId)} · ${esc(approval.risk || 'external')}</p><button class="sf-btn" type="button" data-sf="ap-approve" data-id="${esc(approval.id)}">Aprobar</button> <button class="sf-btn sf-danger" type="button" data-sf="ap-reject" data-id="${esc(approval.id)}">Rechazar</button></article>`).join('')}</section>` : ''}
    ${r.myRole === 'owner' ? `<section class="sf-section"><h3>Capacidades de la sala</h3>
      <form data-aws="grant"><label>Conexión<select name="connectionId">${view.connections.map(connection => `<option value="${esc(connection.id)}"${connection.id === current?.id ? ' selected' : ''}>${esc(connection.name)} (${esc(connection.region)})</option>`).join('')}</select></label>
      <div>${services.map(id => `<label><input type="checkbox" name="svc-${id}"${grantedServices.includes(id) ? ' checked' : ''}> ${esc(labels[id])}</label>`).join('')}</div>
      <div>${agents.map(agent => `<label><input type="checkbox" name="agent-${esc(agent.id)}"${current?.grant?.agentIds?.includes(agent.id) ? ' checked' : ''}> ${esc(agent.name)}</label>`).join('')}</div>
      <small>Sin agentes marcados, cualquier agente de la sala puede usar el conector. Los servicios tienen que estar habilitados en la conexión.</small>
      <button class="sf-btn sf-primary" type="submit">Guardar capacidades</button></form></section>` : ''}
    <section class="sf-section"><h3>Corridas</h3>${view.runs.length ? view.runs.map(runBlock).join('') : '<p>Todavía no hay corridas en esta sala.</p>'}</section>
    ${auditMarkup}`;
    const grant = body.querySelector('form[data-aws="grant"]');
    if (grant) grant.onsubmit = async event => {
      event.preventDefault();
      event.stopPropagation();
      const data = new FormData(grant);
      const connectionId = String(data.get('connectionId') || '');
      const granted = services.filter(id => data.get('svc-' + id));
      const agentIds = agents.map(agent => agent.id).filter(id => data.get('agent-' + id));
      const done = await guarded(event.submitter, () => ctx.api.api.put(`/rooms/${r.id}/aws/grants`, { connectionId, services: granted, agentIds }));
      if (done !== undefined) { ctx.toast('Capacidades guardadas.'); load(); }
    };
    const select = grant.querySelector('select[name="connectionId"]');
    if (select) select.onchange = () => {
      const chosen = view.connections.find(connection => connection.id === select.value);
      const granted = chosen?.grant?.services?.length ? chosen.grant.services : services;
      for (const id of services) {
        const box = grant.querySelector(`[name="svc-${id}"]`);
        if (box) box.checked = granted.includes(id);
      }
      for (const agent of agents) {
        const box = grant.querySelector(`[name="agent-${agent.id}"]`);
        if (box) box.checked = Boolean(chosen?.grant?.agentIds?.includes(agent.id));
      }
    };
  }
  const renderers = { workspace: renderWorkspace, soul: renderSoul, meet: renderMeet, workflows: renderWorkflows, tools: renderTools, agents: renderAgents, drive: renderDrive, whatsapp: renderWhatsapp, ghl: renderGhl, aws: renderAws };

  // --- Eventos del cajón -------------------------------------------------------------

  function wire() {
    drawer = document.getElementById('surface');
    drawer.addEventListener('close', onClosed);
    wireMeetDock();
    drawer.addEventListener('click', async (event) => {
      if (event.target === drawer) { close(); return; }
      const button = event.target.closest('[data-sf]');
      if (!button) return;
      const action = button.dataset.sf;
      const r = room();
      switch (action) {
        case 'close': close(); break;
        case 'reload': load(); break;
        case 'soul-edit': view.editing = true; await load(); focusView(); break;
        case 'soul-cancel': view.editing = false; await load(); focusView(); break;
        case 'soul-latest': view.soul = view.latest || null; view.editing = false; await load(); focusView(); break;
        case 'soul-history':
          view.versions = view.versions ? null : (await guarded(button, () => ctx.api.api.get(`/rooms/${r.id}/soul/versions`)))?.versions || [];
          await load(); break;
        case 'soul-reset':
          if (!window.confirm('¿Quitar el Soul propio? La sala va a heredar el de la organización.')) return;
          { const res = await guarded(button, () => ctx.api.api.del(`/rooms/${r.id}/soul`)); if (res) { view.soul = res.soul; r.soul = res.soul; ctx.toast('La sala vuelve a heredar el Soul de la organización'); load(); } }
          break;
        case 'ritual-add': button.previousElementSibling.insertAdjacentHTML('beforeend', ritualRow()); button.previousElementSibling.lastElementChild.querySelector('input').focus(); break;
        case 'ritual-remove': button.closest('.sf-ritual-row').remove(); break;
        case 'meet-join': {
          const url = button.dataset.url || view.meet?.joinUrl;
          if (url && openJitsiDock(url)) break;
          if (url) window.open(url, '_blank', 'noopener');
          if (ctx.live) ctx.api.api.post(`/rooms/${r.id}/meet/join`, {}).then(() => load()).catch(() => undefined);
          break;
        }
        case 'meet-copy':
          try { await navigator.clipboard.writeText(view.meet.joinUrl.split('#')[0]); ctx.toast('Enlace copiado'); } catch { ctx.toast(view.meet.joinUrl.split('#')[0]); }
          break;
        case 'meet-leave':
          if (dockState.provider === 'jitsi' && dockState.roomId === r.id) { await leaveDock(); break; }
          if (await guarded(button, () => ctx.api.api.post(`/rooms/${r.id}/meet/leave`, {})) !== undefined) load();
          break;
        case 'wf-open': view.workflowId = button.dataset.id; view.runId = null; await load(); focusView(); break;
        case 'wf-back-list': view.workflowId = null; view.runId = null; await load(); focusView(); break;
        case 'wf-back-detail': view.runId = null; await load(); focusView(); break;
        case 'ap-approve': case 'ap-reject': {
          const decision = action === 'ap-approve' ? 'approve' : 'reject';
          const done = await guarded(button, () => ctx.api.api.post(`/rooms/${r.id}/approvals/${encodeURIComponent(button.dataset.id)}/${decision}`, {}));
          if (done !== undefined) { ctx.toast(decision === 'approve' ? 'Aprobado: el agente sigue' : 'Rechazado'); load(); }
          break;
        }
        case 'wf-open-run': view.runId = button.dataset.id; view.workflowId = button.dataset.workflow || view.workflowId; await load(); focusView(); break;
        case 'wf-run': startRun(button); break;
        case 'wf-approve': decideStep(button, 'approve'); break;
        case 'wf-reject': decideStep(button, 'reject'); break;
        case 'ag-open': view.agentId = button.dataset.id; await load(); focusView(); break;
        case 'ag-back': view.agentId = null; await load(); focusView(); break;
        case 'k-add': { const list = drawer.querySelector('.sf-knowledge-list'); list.insertAdjacentHTML('beforeend', knowledgeRow({}, view.files || [])); list.lastElementChild.querySelector('input').focus(); break; }
        case 'k-remove': button.closest('.sf-knowledge').remove(); break;
        case 'drive-folder': view.folder = button.dataset.has ? button.dataset.id : null; await load(); break;
        case 'local-open': { const m = r.messages.find((x) => x.id === button.dataset.id); if (m?.attachment) ctx.openLocalFile(m.attachment); break; }
        case 'wa-open': view.waContact = button.dataset.id; await load(); break;
        case 'wa-back': view.waContact = ''; await load(); break;
        case 'aws-run': {
          const done = await guarded(button, () => ctx.api.api.post(`/rooms/${r.id}/aws/runs`, { connectionId: button.dataset.connection }));
          if (done !== undefined) { ctx.toast('Corrida encolada. Aprobá los pasos que la piden.'); load(); }
          break;
        }
        case 'wa-connect': {
          const done = await guarded(button, () => ctx.api.api.post(`/rooms/${r.id}/whatsapp/connect`, {}));
          if (done !== undefined) load();
          break;
        }
        case 'wa-disconnect': {
          const done = await guarded(button, () => ctx.api.api.post(`/rooms/${r.id}/whatsapp/disconnect`, {}));
          if (done !== undefined) { ctx.toast(tx('wa.disconnected')); load(); }
          break;
        }
        case 'mc-ptt': break;
        default:
          if (action.startsWith('drive-')) driveAction(action, button);
          else if (action.startsWith('mc-')) meetAction(action, button);
          else if (action.startsWith('rt-')) scheduleAction(action, button);
      }
    });
    drawer.addEventListener('change', (event) => {
      const target = event.target;
      if (target.dataset.sfChange === 'tool-enabled' || target.dataset.sfChange === 'tool-approval') changeTool(target);
      if (target.dataset.sfChange === 'drive-upload' && target.files.length) uploadFiles([...target.files]);
      if (target.name === 'k-kind') {
        const row = target.closest('.sf-knowledge');
        for (const [name, kind] of [['k-content', 'text'], ['k-url', 'url'], ['k-file', 'file']]) row.querySelector(`[name=${name}]`).hidden = target.value !== kind;
      }
    });
    drawer.addEventListener('input', (event) => {
      if (event.target.name === 'temperature') event.target.closest('label').querySelector('output').textContent = event.target.value;
    });
    drawer.addEventListener('submit', (event) => {
      event.preventDefault();
      const form = event.target;
      if (form.dataset.sfForm === 'soul') saveSoul(form);
      if (form.dataset.sfForm === 'agent') saveAgent(form);
      if (form.dataset.sfForm === 'meet-settings') saveMeetSettings(form);
      if (form.dataset.sfForm === 'schedule') saveSchedule(form);
      if (form.dataset.sfForm === 'wa-in') saveWhatsapp(form, 'in');
      if (form.dataset.sfForm === 'wa-reply') saveWhatsapp(form, 'reply');
      if (form.dataset.sfForm === 'wa-pair') saveWhatsapp(form, 'pair');
      if (form.dataset.sfForm === 'wa-reactivate') saveWhatsapp(form, 'reactivate');
    });
    drawer.addEventListener('input', (event) => {
      const form = event.target.closest('[data-sf-form="schedule"]');
      if (form && (event.target.dataset.rt === 'cron' || event.target.dataset.rt === 'tz')) previewCron(form);
    });
    drawer.addEventListener('change', (event) => {
      if (event.target.dataset.rt === 'tz') previewCron(event.target.form);
      if (event.target.dataset.rt !== 'type') return;
      for (const field of event.target.form.querySelectorAll('[data-rt-for]')) field.hidden = field.dataset.rtFor !== event.target.value;
    });
    // Push-to-talk: mientras el botón está apretado, lo que digas va para ese agente.
    const ptt = (active) => (event) => {
      const button = event.target.closest?.('[data-sf="mc-ptt"]');
      if (!button || !window.AgoraCall) return;
      if (active) button.setPointerCapture?.(event.pointerId);
      button.classList.toggle('is-active', active);
      window.AgoraCall.pushToTalk(button.dataset.id, active).catch(() => undefined);
    };
    drawer.addEventListener('pointerdown', ptt(true));
    drawer.addEventListener('pointerup', ptt(false));
    drawer.addEventListener('pointercancel', ptt(false));
    let wasConnected = false;
    window.AgoraCall?.onChange((st) => {
      if (panel !== 'meet' || !drawer.open) return;
      if (st.connected !== wasConnected) { wasConnected = st.connected; refreshSoon(); return; }
      const speaking = new Set(st.participants.filter((p) => p.speaking).map((p) => p.identity));
      drawer.querySelectorAll('.sf-people [data-identity]').forEach((li) => li.classList.toggle('is-speaking', speaking.has(li.dataset.identity)));
    });
    drawer.addEventListener('dragover', (event) => {
      const zone = event.target.closest('[data-sf-drop]');
      if (!zone) return;
      event.preventDefault();
      zone.classList.add('is-over');
    });
    drawer.addEventListener('dragleave', (event) => event.target.closest('[data-sf-drop]')?.classList.remove('is-over'));
    drawer.addEventListener('drop', (event) => {
      const zone = event.target.closest('[data-sf-drop]');
      if (!zone) return;
      event.preventDefault();
      zone.classList.remove('is-over');
      if (event.dataTransfer.files.length) uploadFiles([...event.dataTransfer.files]);
    });
  }

  let refreshTimer;
  function refreshSoon() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => { if (drawer.open) load(); }, 250);
  }

  function hintEscape(value) {
    return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  }

  function hintMarkup(title, steps) {
    const items = steps.map(([name, text]) => `<li><strong>${hintEscape(name)}.</strong> ${hintEscape(text)}</li>`).join('');
    return `<span class="section-hint"><button type="button" class="hint-i" aria-label="${hintEscape(tx('hint.label'))}: ${hintEscape(title)}" aria-expanded="false"><span aria-hidden="true">i</span></button><template class="hint-source"><strong>${hintEscape(title)}</strong><ol>${items}</ol></template></span>`;
  }

  let hintFloat = null;
  let hintPinned = null;
  let hintHover = null;
  let hintHideTimer = 0;

  function ensureHintFloat() {
    if (hintFloat) return hintFloat;
    hintFloat = document.createElement('div');
    hintFloat.id = 'hint-float';
    hintFloat.className = 'hint-float';
    hintFloat.hidden = true;
    document.body.append(hintFloat);
    hintFloat.addEventListener('pointerenter', () => clearTimeout(hintHideTimer));
    hintFloat.addEventListener('pointerleave', () => scheduleHintHide());
    return hintFloat;
  }

  function placeHint(anchor) {
    const card = ensureHintFloat();
    const rect = anchor.getBoundingClientRect();
    card.hidden = false;
    const width = card.offsetWidth;
    const height = card.offsetHeight;
    let left = rect.left;
    if (left + width > window.innerWidth - 12) left = window.innerWidth - 12 - width;
    if (left < 12) left = 12;
    let top = rect.bottom + 8;
    if (top + height > window.innerHeight - 12) top = Math.max(12, rect.top - height - 8);
    card.style.left = `${Math.round(left)}px`;
    card.style.top = `${Math.round(top)}px`;
  }

  function closeHint(hint) {
    if (!hint) return;
    hint.classList.remove('is-open');
    hint.querySelector('.hint-i')?.setAttribute('aria-expanded', 'false');
    if (hintPinned === hint) hintPinned = null;
    if (hintHover === hint) hintHover = null;
  }

  function openHint(hint, pin) {
    const source = hint.querySelector('.hint-source');
    if (!source) return;
    const card = ensureHintFloat();
    const same = hintHover === hint && !card.hidden;
    if (pin && hintPinned && hintPinned !== hint) closeHint(hintPinned);
    hintHover = hint;
    if (pin) hintPinned = hint;
    if (!same) card.innerHTML = source.innerHTML;
    hint.classList.add('is-open');
    hint.querySelector('.hint-i')?.setAttribute('aria-expanded', 'true');
    placeHint(hint.querySelector('.hint-i') || hint);
  }

  function hideHintCard() {
    if (hintHover) closeHint(hintHover);
    if (!hintPinned && hintFloat) hintFloat.hidden = true;
  }

  function scheduleHintHide() {
    clearTimeout(hintHideTimer);
    hintHideTimer = setTimeout(() => { if (!hintPinned) hideHintCard(); }, 140);
  }

  function hintSteps(prefix, count) {
    return Array.from({ length: count }, (_, index) => {
      const n = index + 1;
      return [tx(prefix + '.' + n + '.lead'), tx(prefix + '.' + n + '.body')];
    });
  }

  function mountStaticHints() {
    const lang = document.documentElement.lang || 'es';
    if (mountStaticHints.lang === lang && document.querySelector('.section-hint')) return;
    mountStaticHints.lang = lang;
    if (hintFloat) hintFloat.hidden = true;
    hintPinned = null;
    hintHover = null;
    document.querySelectorAll('.section-hint').forEach((node) => node.remove());
    document.getElementById('side-hint')?.remove();
    const place = (host, position, title, steps) => {
      if (!host) return;
      host.insertAdjacentHTML(position, hintMarkup(title, steps));
    };
    place(document.querySelector('.chat-tabs'), 'beforeend', tx('hint.column.title'), hintSteps('hint.column', 4));
    place(document.getElementById('send')?.parentElement, 'beforeend', tx('hint.write.title'), hintSteps('hint.write', 5));
    const send = document.getElementById('send');
    const composerHint = send?.parentElement?.querySelector('.section-hint');
    if (send && composerHint) send.before(composerHint);
    place(document.querySelector('.meet-dock-actions'), 'beforeend', tx('hint.meet.title'), hintSteps('hint.meet', 3));
    const search = document.querySelector('.sidebar .search');
    if (search) search.insertAdjacentHTML('afterend', `<div class="side-hint" id="side-hint">${hintMarkup(tx('hint.space.title'), hintSteps('hint.space', 4))}</div>`);
    place(document.querySelector('.home-actions'), 'beforeend', tx('hint.start.title'), hintSteps('hint.start', 3));
  }

  const finePointer = window.matchMedia('(hover: hover) and (pointer: fine)');
  document.addEventListener('pointerover', (event) => {
    if (!finePointer.matches || hintPinned) return;
    const hint = event.target.closest?.('.section-hint');
    if (!hint || hintHover === hint) return;
    clearTimeout(hintHideTimer);
    openHint(hint, false);
  });
  document.addEventListener('pointerout', (event) => {
    const hint = event.target.closest?.('.section-hint');
    if (!hint || hintPinned) return;
    const next = event.relatedTarget;
    if (hint.contains(next) || hintFloat?.contains(next)) return;
    scheduleHintHide();
  });
  document.addEventListener('focusin', (event) => {
    const hint = event.target.closest?.('.section-hint');
    if (!hint) return;
    clearTimeout(hintHideTimer);
    openHint(hint, false);
  });
  document.addEventListener('focusout', (event) => {
    const hint = event.target.closest?.('.section-hint');
    if (!hint || hintPinned) return;
    const next = event.relatedTarget;
    if (hint.contains(next) || hintFloat?.contains(next)) return;
    scheduleHintHide();
  });
  document.addEventListener('click', (event) => {
    const button = event.target.closest?.('.hint-i');
    if (button) {
      event.preventDefault();
      event.stopPropagation();
      const hint = button.closest('.section-hint');
      if (hintPinned === hint) {
        closeHint(hint);
        if (hintFloat) hintFloat.hidden = true;
        return;
      }
      openHint(hint, true);
      return;
    }
    if (hintPinned && !hintFloat?.contains(event.target)) {
      closeHint(hintPinned);
      if (hintFloat) hintFloat.hidden = true;
    }
  }, true);
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || (!hintPinned && !hintHover)) return;
    closeHint(hintPinned || hintHover);
    if (hintFloat) hintFloat.hidden = true;
  });
  window.addEventListener('scroll', () => {
    const current = hintPinned || hintHover;
    if (!current || hintFloat?.hidden) return;
    placeHint(current.querySelector('.hint-i') || current);
  }, true);
  window.addEventListener('resize', () => {
    const current = hintPinned || hintHover;
    if (!current || hintFloat?.hidden) return;
    placeHint(current.querySelector('.hint-i') || current);
  });

  window.AgoraHints = { markup: hintMarkup };

  window.AgoraSurface = {
    init(context) {
      ctx = context;
      renderMenu();
      wireMenu();
      mountStaticHints();
      wire();
    },
    open,
    closeMenu,
    /** La sala visible cambió o se volvió a dibujar. */
    update() {
      mountStaticHints();
      if (!ctx) return;
      const r = room();
      renderMenu();
      window.RoomsProspecting?.mount(ctx, r);
      document.getElementById('room-menu').classList.toggle('is-disabled', !r);
      if (dockState.roomId && (!r || r.id !== dockState.roomId)) leaveDock({ silent: true });
      if (!drawer.open || !r) return;
      if (r.id !== panelRoom) {
        panelRoom = r.id;
        view = {};
        drawer.querySelector('.sf-head p').textContent = r.name;
        $body().innerHTML = '';
        load();
      }
    },
    /** Evento en vivo de una sala (SSE). */
    notify(roomId, event) {
      if (!drawer?.open || roomId !== panelRoom) return;
      const type = event?.type || '';
      if (panel === 'soul' && type === 'soul.updated') {
        const soul = event.data?.payload?.soul;
        if (view.editing) {
          const error = drawer.querySelector('.sf-error');
          if (soul && soul.version !== view.soul?.version && error) { error.hidden = false; error.innerHTML = `Alguien guardó una versión nueva del Soul (v${esc(soul.version)}). <button type="button" class="sf-link" data-sf="soul-latest">Ver la última versión</button>`; view.latest = soul; }
        } else if (soul) { view.soul = soul; view.versions = null; refreshSoon(); }
      }
      if (panel === 'drive' && type.startsWith('drive.')) refreshSoon();
      if (panel === 'meet' && type === 'meet.transcript_segment') {
        const payload = event.data?.payload || {};
        if (!view.meet?.session || payload.sessionId !== view.meet.session.id || !appendSegments(payload.segments || [])) refreshSoon();
      } else if (panel === 'meet' && type.startsWith('meet.')) refreshSoon();
      if (panel === 'workflows' && type.startsWith('schedule.')) refreshSoon();
      if (panel === 'aws' && (type === 'aws.run_updated' || type === 'aws.grant_updated' || type.startsWith('tool.approval'))) refreshSoon();
      if (panel === 'tools' && type.startsWith('tool.approval')) refreshSoon();
      if (panel === 'workflows' && (type.startsWith('workflow.') || type === 'tool.approval_requested')) {
        const payload = event.data?.payload || {};
        const runId = payload.runId || payload.run?.id;
        if (view.runId ? !runId || runId === view.runId : !view.workflowId) refreshSoon();
      }
    }
  };
})();

;(function initSuperadminConsole() {
  async function apiJson(path, method, body) {
    const res = await fetch('/api/v1' + path, {
      method: method || 'GET',
      credentials: 'include',
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || ('Error ' + res.status));
    return data;
  }

  function openModal(status, refreshBtn) {
    const existing = document.getElementById('sf-sa-modal');
    if (existing) existing.remove();
    const wrap = document.createElement('div');
    wrap.id = 'sf-sa-modal';
    wrap.className = 'sf-sa-backdrop';
    const card = document.createElement('div');
    card.className = 'sf-sa-card';
    wrap.append(card);

    const h = document.createElement('h3');
    h.textContent = '🛡️ Consola Superadmin (2FA)';
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'sf-sa-close';
    close.textContent = '×';
    close.onclick = () => wrap.remove();
    const top = document.createElement('div');
    top.className = 'sf-sa-top';
    top.append(h, close);
    card.append(top);

    const msg = document.createElement('p');
    msg.className = 'sf-muted';
    const err = document.createElement('p');
    err.className = 'sf-sa-err';

    const pwd = document.createElement('input');
    pwd.type = 'password';
    pwd.placeholder = 'Tu contraseña de acceso';
    pwd.className = 'sf-sa-input';

    const code = document.createElement('input');
    code.type = 'text';
    code.inputMode = 'numeric';
    code.maxLength = 8;
    code.placeholder = 'Código 2FA (6 dígitos)';
    code.className = 'sf-sa-input';

    const secretBox = document.createElement('div');
    secretBox.className = 'sf-sa-secret';
    secretBox.hidden = true;

    const actions = document.createElement('div');
    actions.className = 'sf-sa-actions';

    if (status.unlocked) {
      msg.textContent = 'Sesión superadmin activa hasta ' + new Date(status.unlockedUntil).toLocaleTimeString() + '.';
      const lockBtn = document.createElement('button');
      lockBtn.type = 'button';
      lockBtn.className = 'sf-btn';
      lockBtn.textContent = 'Bloquear ahora';
      lockBtn.onclick = async () => {
        await apiJson('/superadmin/lock', 'POST', {});
        wrap.remove();
        refreshBtn();
      };
      actions.append(lockBtn);
      card.append(msg, actions);
    } else if (!status.totpEnabled) {
      msg.textContent = 'Primera configuración: ingresá tu contraseña para generar la clave TOTP (Google Authenticator / Authy).';
      const genBtn = document.createElement('button');
      genBtn.type = 'button';
      genBtn.className = 'sf-btn';
      genBtn.textContent = '1. Generar clave 2FA';

      const enableBtn = document.createElement('button');
      enableBtn.type = 'button';
      enableBtn.className = 'sf-btn';
      enableBtn.textContent = '2. Activar y entrar';
      enableBtn.hidden = true;
      code.hidden = true;

      genBtn.onclick = async () => {
        err.textContent = '';
        try {
          const setup = await apiJson('/superadmin/totp/setup', 'POST', { password: pwd.value });
          secretBox.hidden = false;
          secretBox.textContent = 'Clave Base32 para Authenticator/Authy: ' + setup.secret + '\nURI: ' + setup.otpauthUrl;
          code.hidden = false;
          enableBtn.hidden = false;
          genBtn.hidden = true;
        } catch (e) { err.textContent = e.message; }
      };
      enableBtn.onclick = async () => {
        err.textContent = '';
        try {
          await apiJson('/superadmin/totp/enable', 'POST', { password: pwd.value, code: code.value });
          wrap.remove();
          location.reload();
        } catch (e) { err.textContent = e.message; }
      };
      actions.append(genBtn, enableBtn);
      card.append(msg, pwd, secretBox, code, err, actions);
    } else {
      msg.textContent = 'Ingresá tu contraseña y el código de 6 dígitos de tu app 2FA para desbloquear la sala.';
      const unlockBtn = document.createElement('button');
      unlockBtn.type = 'button';
      unlockBtn.className = 'sf-btn';
      unlockBtn.textContent = 'Desbloquear sala';
      unlockBtn.onclick = async () => {
        err.textContent = '';
        try {
          await apiJson('/superadmin/unlock', 'POST', { password: pwd.value, code: code.value });
          wrap.remove();
          location.reload();
        } catch (e) { err.textContent = e.message; }
      };
      actions.append(unlockBtn);
      card.append(msg, pwd, code, err, actions);
    }

    document.body.append(wrap);
  }

  async function mount() {
    const status = await apiJson('/superadmin/status').catch(() => null);
    if (!status || !status.isOwner) return;
    let btn = document.getElementById('sf-sa-trigger');
    if (!btn) {
      btn = document.createElement('button');
      btn.id = 'sf-sa-trigger';
      btn.type = 'button';
      btn.className = 'sf-sa-trigger';
      document.body.append(btn);
    }
    const updateLabel = (st) => {
      btn.textContent = st.unlocked ? '🔓 Superadmin' : '🛡️ Superadmin';
      btn.onclick = () => openModal(st, () => apiJson('/superadmin/status').then(updateLabel).catch(() => {}));
    };
    updateLabel(status);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
  else setTimeout(mount, 800);
})();
