(function () {
  'use strict';

  const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[char]);
  const normalize = (value) => String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const groupName = (kind) => kind === 'department' ? 'Departamento' : 'Proyecto';
  const configurations = {
    create: ['Crear sala', 'Reuní al equipo y elegí la primera pieza que van a trabajar.'],
    members: ['Participantes', ''],
    search: ['Buscar en el espacio de trabajo', ''],
    edit: ['Editar pieza', 'Al guardar, el equipo podrá consultar la nueva versión.'],
    expand: ['Vista ampliada', ''],
    about: ['Cómo usar Ágora', ''],
    login: ['Entrar a Ágora', 'Usá tu correo del espacio de trabajo.'],
    account: ['Tu cuenta', '']
  };
  const demoUsers = [
    ['seba@estudionorte.test', 'Seba', 'Estudio Norte · administración'],
    ['julia@estudionorte.test', 'Julia', 'Estudio Norte · diseño de producto'],
    ['ana@tallersur.test', 'Ana', 'Taller Sur · otra organización']
  ];
  let activeController;

  function field(key, title, content, options = {}) {
    const settings = `id="ag-${key}" name="${key}" ${options.required ? 'required' : ''}`;
    const prompt = `placeholder="${escape(options.placeholder || '')}"`;
    const safe = escape(content);
    const input = options.multi
      ? `<textarea ${settings} ${prompt} rows="${options.rows || 2}" maxlength="${options.max || 500}">${safe}</textarea>`
      : `<input type="text" ${settings} ${prompt} value="${safe}" maxlength="${options.max || 100}" ${options.focus ? 'autofocus' : ''}>`;
    return `<label class="ag-field" for="ag-${key}"><span>${escape(title)}</span>${input}</label>`;
  }

  function options(name, items, selected) {
    return `<div class="ag-options">${items.map(([value, label, icon]) => `<label class="ag-option"><input type="radio" name="${name}" value="${value}" ${selected === value ? 'checked' : ''}><span>${icon}${escape(label)}</span></label>`).join('')}</div>`;
  }

  function member(ctx, person, { select = false, checked = false, fixed = false } = {}) {
    const presence = person.type === 'agent' ? 'Agente' : 'Persona';
    const role = person.role ? `${presence} · ${person.role}` : presence;
    const avatar = ctx.avatar(person.id, 34);
    const detail = `<span class="ag-person-copy"><strong>${escape(person.name)}</strong><small>${escape(role)}</small></span>`;
    return select
      ? `<label class="ag-person ag-pick">${avatar}${detail}<input type="checkbox" name="members" value="${escape(person.id)}" ${checked ? 'checked' : ''} ${fixed ? 'disabled' : ''} aria-label="${escape(person.name)}"></label>`
      : `<div class="ag-person">${avatar}${detail}</div>`;
  }

  function formActions(label, icon = '') {
    return `<p class="ag-error" role="alert" hidden></p><div class="ag-actions"><button type="button" class="ag-quiet" data-action="close">Cancelar</button><button type="submit" class="ag-primary">${icon}${escape(label)}</button></div>`;
  }

  function createPanel(ctx) {
    const people = Object.values(ctx.M.people);
    return `<form data-form="create" class="ag-form"><label class="ag-field"><span>Plantilla</span><select name="workspaceTemplate"><option value="">Personalizada</option>${window.AgoraWorkspace.templates.map((t,i)=>`<option value="${i}">${escape(t[0])}</option>`).join('')}</select></label>${field('name', 'Nombre de la sala', '', { required: false, focus: true, max: 80, placeholder: 'Ej. Campaña de primavera' })}
      ${field('description', 'Descripción (opcional)', '', { multi: true, max: 320, placeholder: '¿Qué van a trabajar en esta sala?' })}
      <fieldset><legend>Tipo de sala</legend>${options('kind', [['project', 'Proyecto', ctx.icon('layers', 16)], ['department', 'Departamento', ctx.icon('building-2', 16)]], 'project')}</fieldset>
      <fieldset><legend>Pieza inicial</legend>${options('type', [['document', 'Documento', ctx.icon('file-text', 16)], ['poster', 'Cartel', ctx.icon('image', 16)]], 'document')}</fieldset>
      <fieldset><legend>Participantes</legend><div class="ag-people">${people.map((p) => member(ctx, p, { select: true, checked: p.id === ctx.M.currentUser || (p.key ?? p.id) === 'nico', fixed: p.id === ctx.M.currentUser })).join('')}</div></fieldset>
      ${formActions('Crear sala', ctx.icon('plus', 15))}</form>`;
  }

  function membersPanel(ctx) {
    const selected = new Set(ctx.room.members);
    const participants = Array.from(selected, (id) => ctx.M.people[id]).filter(Boolean);
    const remaining = Object.values(ctx.M.people).filter((person) => !selected.has(person.id));
    const directory = remaining.length
      ? `<fieldset><legend>Invitar del directorio</legend><div class="ag-people">${remaining.map((person) => member(ctx, person, { select: true })).join('')}</div></fieldset>${formActions('Añadir a la sala', ctx.icon('user-plus', 15))}`
      : `<p class="ag-footnote">Todas las personas y agentes del directorio forman parte de esta sala.</p>`;
    return `<form data-form="members" class="ag-form"><section class="ag-section"><h3>En esta sala <span>${participants.length}</span></h3><div class="ag-people">${participants.map((person) => member(ctx, person)).join('')}</div></section>${directory}</form>`;
  }

  function editPanel(ctx) {
    const art = ctx.room.artifact;
    const poster = art.type === 'poster';
    const extra = poster
      ? `<label class="ag-field" for="ag-color"><span>Color principal</span><div class="ag-color"><input type="color" id="ag-color" name="color" value="${/^#[\da-f]{6}$/i.test(art.color) ? escape(art.color) : '#3758ef'}"><output for="ag-color">${escape(/^#[\da-f]{6}$/i.test(art.color) ? art.color : '#3758ef')}</output></div></label>`
      : field('points', 'Puntos del documento (uno por línea)', (art.points || []).join('\n'), { multi: true, rows: 5, max: 10000 });
    return `<form data-form="edit" class="ag-form">${field('name', 'Nombre del entregable', art.name, { required: true, focus: true, max: 140 })}${field('headline', poster ? 'Titular del cartel' : 'Título del documento', art.headline, { required: true, max: 240 })}${field('subtitle', 'Subtítulo', art.subtitle, { multi: true, max: 1000 })}${extra}${formActions('Guardar versión', ctx.icon('check', 15))}</form>`;
  }

  function searchPanel(ctx) {
    return `<label class="ag-search">${ctx.icon('search', 19)}<input type="search" id="ag-find" placeholder="Buscar salas, mensajes o entregables…" aria-label="Buscar salas, mensajes o entregables" autocomplete="off" autofocus></label><div class="ag-search-status" aria-live="polite"></div><div class="ag-results"></div>`;
  }

  function showResults(dialog, ctx, term) {
    const needle = normalize(term.trim());
    const matches = [];
    for (const room of ctx.state.rooms) {
      const roomMatch = [room.name, room.description].some((s) => normalize(s).includes(needle));
      if (roomMatch) matches.push([room.id, room.name, groupName(room.kind), room.icon || 'layers']);
      if (!needle) continue;
      const art = room.artifact || {};
      const matched = [art.name, art.headline, art.subtitle, ...(art.points || [])].find((s) => normalize(s).includes(needle));
      if (matched) matches.push([room.id, matched, `${room.name} · Entregable`, 'file-text']);
      for (const msg of [...(room.messages || [])].reverse()) {
        if (normalize(msg.text).includes(needle)) matches.push([room.id, msg.text, `${room.name} · ${ctx.M.people[msg.author]?.name || 'Mensaje'}`, 'message-square']);
      }
    }
    const limited = matches.slice(0, 60);
    const status = needle ? `${matches.length} ${matches.length === 1 ? 'resultado' : 'resultados'}${matches.length > 60 ? ' · primeros 60' : ''}` : 'Espacios';
    dialog.querySelector('.ag-search-status').textContent = status;
    dialog.querySelector('.ag-results').innerHTML = limited.length ? limited.map(([id, title, detail, icon]) => `<button type="button" class="ag-result" data-room="${escape(id)}"><span class="ag-result-icon">${ctx.icon(icon, 17)}</span><span><strong>${escape(title)}</strong><small>${escape(detail)}</small></span>${ctx.icon('arrow-up-right', 15)}</button>`).join('') : '<p class="ag-empty">Prueba con otra palabra o el nombre de una sala.</p>';
  }

  function aboutPanel(ctx) {
    const steps = [
      ['layout-panel-left', 'Elige una sala', 'Los departamentos permanecen abiertos. Crea un proyecto para reunir a personas y especialistas en torno a una entrega.'],
      ['messages-square', 'Trabaja en la conversación', 'Escribe al equipo o menciona a un agente con @. Puedes pedirle un cambio en el entregable de la sala.'],
      ['history', 'Revisa la pieza y sus versiones', 'Abre la vista ampliada para ver el resultado o usa el editor para ajustar el contenido y guardar una versión.']
    ];
    const footnote = ctx.live
      ? 'Estás conectado al servidor de Ágora: los mensajes, las piezas y los archivos se guardan para todo el equipo y se actualizan en vivo. Desde la barra superior abrís el Soul, Meet, Workflows, Tools, Agentes y el Drive de cada sala.'
      : 'Esta demo guarda los cambios en este navegador y simula las respuestas de los agentes. Las invitaciones añaden miembros al equipo local. Para trabajar en equipo, iniciá el servidor (npm run dev en server/) y abrí http://127.0.0.1:4300.';
    return `<div class="ag-guide">${steps.map(([glyph, title, detail]) => `<section>${ctx.icon(glyph, 19)}<div><h3>${title}</h3><p>${detail}</p></div></section>`).join('')}<div class="ag-examples"><h3>Prueba en el chat</h3><p>En un cartel, «Cambiá el color a verde» o «Cambiá el titular a “Forma estudio”».</p><p>En un documento, «Agregá un punto: revisar el presupuesto».</p></div><p class="ag-footnote">${escape(footnote)}</p></div>`;
  }

  function loginPanel() {
    const quick = demoUsers.map(([email, name, detail]) => `<button type="button" class="ag-result" data-login="${escape(email)}"><span class="ag-result-icon">${escape(name.charAt(0))}</span><span><strong>${escape(name)}</strong><small>${escape(detail)}</small></span></button>`).join('');
    return `<form data-form="login" class="ag-form">${field('email', 'Correo', '', { required: true, focus: true, max: 320, placeholder: 'nombre@empresa.com' })}
      <label class="ag-field" for="ag-password"><span>Contraseña</span><input type="password" id="ag-password" name="password" autocomplete="current-password" maxlength="200" placeholder="Vacía para el acceso de desarrollo"></label>
      ${formActions('Entrar')}
      <section class="ag-section"><h3>Acceso rápido de desarrollo</h3><div class="ag-results">${quick}</div></section></form>`;
  }

  function accountPanel(ctx) {
    const me = ctx.M.me || {};
    return `<div class="ag-form"><div class="ag-people">${member(ctx, { id: ctx.M.currentUser, name: me.name || '', role: me.email || '', type: 'human' })}</div>
      <p class="ag-footnote">${escape(ctx.M.space?.name || '')} · ${me.orgRole === 'admin' ? 'Administración' : 'Miembro'}</p>
      <div class="ag-actions"><button type="button" class="ag-quiet" data-action="close">Cerrar</button><button type="button" class="ag-primary" data-action="logout">${ctx.icon('log-out', 15)}Cerrar sesión</button></div></div>`;
  }

  function open(mode, ctx) {
    const dialog = document.getElementById('dialog');
    if (!dialog || !Object.hasOwn(configurations, mode)) return;
    if (activeController) activeController.abort();
    const controller = new AbortController();
    activeController = controller;
    const events = { signal: controller.signal };
    const [heading, description] = configurations[mode];
    const title = mode === 'expand' ? ctx.room.artifact.name || heading : heading;
    const subtitle = ['members', 'expand'].includes(mode) ? ctx.room.name : description;
    const panels = { create: createPanel, members: membersPanel, search: searchPanel, edit: editPanel, about: aboutPanel, login: loginPanel, account: accountPanel, expand: (c) => `<div class="ag-preview">${c.poster(c.room.artifact)}</div>` };
    if (mode === 'edit' && !ctx.room.artifact) { ctx.toast('La sala todavía no tiene una pieza para editar.'); return; }
    dialog.classList.add('ag-dialog');
    dialog.dataset.agMode = mode;
    dialog.setAttribute('aria-labelledby', 'ag-heading');
    if (subtitle) dialog.setAttribute('aria-describedby', 'ag-subtitle');
    else dialog.removeAttribute('aria-describedby');
    dialog.innerHTML = `<div class="ag-shell"><header class="ag-head"><div><h2 id="ag-heading">${escape(title)}</h2>${subtitle ? `<p id="ag-subtitle">${escape(subtitle)}</p>` : ''}</div>${mode === 'login' ? '' : `<button class="ag-close" type="button" data-action="close" aria-label="Cerrar">${ctx.icon('x', 19)}</button>`}</header><div class="ag-body">${panels[mode](ctx)}</div></div>`;
    if (mode === 'search') showResults(dialog, ctx, '');
    if (!dialog.open) dialog.showModal();
    const focus = dialog.querySelector('[autofocus]') || dialog.querySelector('.ag-close');
    focus.focus({ preventScroll: true });
    dialog.addEventListener('close', () => { if (!dialog.open) controller.abort(); }, events);
    if (mode === 'login') dialog.addEventListener('cancel', (event) => event.preventDefault(), events);
    dialog.addEventListener('click', (event) => {
      const action = event.target.closest('[data-action]');
      if (mode === 'login' && (event.target === dialog || action?.dataset.action === 'close')) return;
      if (event.target === dialog || action?.dataset.action === 'close') { dialog.close(); return; }
      if (action?.dataset.action === 'logout') { ctx.onLogout(); return; }
      const quick = event.target.closest('[data-login]');
      if (quick) { const form = dialog.querySelector('form'); form.email.value = quick.dataset.login; form.password.value = ''; form.requestSubmit(); return; }
      const targetRoom = event.target.closest('[data-room]');
      if (targetRoom) { dialog.close(); ctx.onRoom(targetRoom.dataset.room); }
    }, events);
    dialog.addEventListener('change', (event) => {
      if (event.target.name !== 'workspaceTemplate') return;
      const form = event.target.form;
      const template = window.AgoraWorkspace.templates[event.target.value];
      form.elements.namedItem('name').value = template?.[0] || '';
      form.elements.description.value = template?.[2] || '';
      form.elements.kind.value = template?.[1] || 'project';
      form.elements.type.value = 'document';
      for (const box of form.querySelectorAll('[name="members"]:enabled')) {
        const person = ctx.M.people[box.value];
        box.checked = template?.[3] === 'ai-factory'
          ? person.type === 'agent' && /tech lead|fullstack|frontend|devops|^QA|seguridad|n8n|soporte IT|^tecnología$/i.test(person.role)
          : (person.key ?? person.id) === 'nico';
      }
    }, events);
    dialog.addEventListener('input', (event) => {
      if (event.target.id === 'ag-find') showResults(dialog, ctx, event.target.value);
      if (event.target.id === 'ag-color') dialog.querySelector('.ag-color output').textContent = event.target.value;
      const error = dialog.querySelector('.ag-error');
      if (error) error.hidden = true;
    }, events);
    dialog.addEventListener('submit', async (event) => {
      event.preventDefault();
      const form = event.target;
      if (!form.matches('[data-form]') || form.dataset.busy) return;
      const data = new FormData(form);
      const str = (key) => String(data.get(key) ?? '').trim();
      const selected = data.getAll('members').map(String);
      const submit = form.querySelector('[type=submit]');
      form.dataset.busy = '1';
      if (submit) submit.disabled = true;
      try {
        if (mode === 'login') {
          if (!str('email')) throw Error('Escribí tu correo.');
          await ctx.onLogin(str('email'), String(data.get('password') ?? ''));
        } else if (mode === 'create') {
          const template = str('workspaceTemplate') === '' ? null : window.AgoraWorkspace.templates[Number(str('workspaceTemplate'))];
          if (!str('name') && !template) throw Error('Escribí un nombre para la sala.');
          const roster = [...new Set([ctx.M.currentUser, ...selected])];
          const room = await ctx.M.createRoom(ctx.state, { name: str('name') || template?.[0], description: str('description'), kind: str('kind'), members: roster, type: str('type'), brief: template?.[3] === 'ai-factory' ? window.AgoraWorkspace.factoryBrief : null });
          if (!room) throw Error('No se pudo crear la sala. Revisá el nombre.');
          dialog.close(); ctx.onRoom(room.id); ctx.toast('Sala creada');
        } else if (mode === 'members') {
          if (!selected.length) throw Error('Selecciona al menos una persona o un agente.');
          const added = await ctx.M.invite(ctx.state, ctx.room.id, selected);
          dialog.close(); ctx.onChange(); ctx.toast(!added.length ? 'El equipo ya estaba en la sala' : added.length === 1 ? 'Participante añadido' : 'Participantes añadidos');
        } else if (mode === 'edit') {
          if (!str('name') || !str('headline')) throw Error('Completa el nombre y el título antes de guardar.');
          const patch = { name: str('name'), headline: str('headline'), subtitle: str('subtitle') };
          if (ctx.room.artifact.type === 'poster') patch.color = str('color');
          else patch.points = str('points').split('\n').map((line) => line.trim()).filter(Boolean);
          const version = await ctx.M.edit(ctx.state, ctx.room.id, patch, 'Edición de la pieza');
          dialog.close(); ctx.onChange(); ctx.toast(version ? 'Versión guardada' : 'La pieza ya estaba actualizada');
        }
      } catch (issue) {
        const error = form.querySelector('.ag-error');
        if (error) { error.textContent = issue.message || 'No se ha podido guardar el cambio. Vuelve a intentarlo.'; error.hidden = false; }
        if (mode === 'edit') ctx.onChange();
      } finally {
        delete form.dataset.busy;
        if (submit) submit.disabled = false;
      }
    }, events);
  }

  window.AgoraDialogs = { open };
})();
