(() => {
  let api, toast, trigger, dialog, banner, items = [], currentRefresh, serviceWorker;
  let seen, deciding = false;
  const dismissed = new Set();
  const key = item => item.runId + ':' + item.stepId;
  function element(parent, tag, text, className) {
    const node = document.createElement(tag);
    node.textContent = text;
    if (className) node.className = className;
    parent.append(node);
    return node;
  }
  function button(parent, text, action, primary = false) {
    const node = element(parent, 'button', text, primary ? 'ag-primary' : 'muted-btn');
    node.type = 'button';
    node.onclick = action;
    return node;
  }
  function open() {
    if (!dialog.open) dialog.showModal();
    render();
    refresh();
  }
  async function enableNative() {
    try {
      const permission = await Notification.requestPermission();
      toast(permission === 'granted' ? 'Avisos del navegador activados.' : 'Podés cambiar el permiso en los ajustes del navegador.');
    } catch {
      toast('El navegador no permitió activar los avisos.');
    }
    render();
  }
  async function notify(item) {
    if (!document.hidden || globalThis.Notification?.permission !== 'granted') return;
    const title = 'Ágora · ' + item.roomName;
    const options = {
      body: [item.title, item.message].filter(Boolean).join('\n').slice(0, 220),
      tag: 'decision-' + key(item),
      data: { agoraApproval: true }
    };
    try {
      const registration = await serviceWorker;
      if (registration?.active) {
        await registration.showNotification(title, { ...options, actions: [{ action: 'review', title: 'Ver decisión' }] });
        return;
      }
      const notice = new Notification(title, options);
      notice.onclick = () => { window.focus(); open(); notice.close(); };
    } catch {
      // La bandeja sigue disponible si el sistema no admite avisos nativos.
    }
  }
  async function decide(item, action) {
    if (deciding) return;
    deciding = true;
    render();
    try {
      const path = '/rooms/' + encodeURIComponent(item.roomId) + '/runs/' + encodeURIComponent(item.runId)
        + '/steps/' + encodeURIComponent(item.stepId) + '/' + action;
      await api.post(path, {});
      await currentRefresh;
      items = items.filter(entry => key(entry) !== key(item));
      toast(action === 'approve' ? 'Aprobaste el paso.' : 'Denegaste el paso.');
    } catch (error) {
      toast(error.status === 409 ? 'Esta decisión ya fue resuelta.' : error.message);
    } finally {
      deciding = false;
      render();
      await refresh();
    }
  }
  function review(item) {
    if (dialog.open) dialog.close();
    document.dispatchEvent(new CustomEvent('agora-open-decision', { detail: {
      roomId: item.roomId,
      title: item.title,
      message: item.message,
      at: item.startedAt
    }}));
  }
  function actionsFor(parent, item) {
    const actions = element(parent, 'div', '', 'ag-actions');
    button(actions, 'Revisar', () => review(item));
    if (!item.canDecide) {
      element(parent, 'small', 'Pendiente de una persona autorizada en esta sala.');
      return;
    }
    button(actions, 'Denegar', () => decide(item, 'reject')).disabled = deciding;
    button(actions, 'Aprobar', () => decide(item, 'approve'), true).disabled = deciding;
  }
  function decisionDetails(parent, item) {
    element(parent, 'small', item.roomName + ' · ' + item.workflowName);
    element(parent, 'h3', item.title);
    if (item.message) element(parent, 'p', item.message);
    if (Object.keys(item.inputs).length) {
      const details = element(parent, 'details', '');
      element(details, 'summary', 'Datos para la decisión');
      element(details, 'pre', JSON.stringify(item.inputs, null, 2));
    }
  }
  function render() {
    trigger.textContent = items.length ? 'Aprobaciones (' + items.length + ')' : 'Aprobaciones';
    trigger.classList.toggle('has-decisions', items.length > 0);
    const newest = items.findLast(item => !dismissed.has(key(item)));
    banner.replaceChildren();
    banner.hidden = !newest || dialog.open;
    if (!banner.hidden) {
      decisionDetails(banner, newest);
      actionsFor(banner, newest);
      button(banner, 'Ocultar aviso', () => { dismissed.add(key(newest)); render(); });
    }
    if (!dialog.open) return;
    const body = dialog.querySelector('.approval-list');
    body.replaceChildren();
    if (!items.length) element(body, 'p', 'No hay decisiones pendientes.');
    for (const item of items) {
      const card = element(body, 'article', '', 'sf-card approval-card');
      decisionDetails(card, item);
      actionsFor(card, item);
    }
    const settings = dialog.querySelector('.approval-settings');
    settings.replaceChildren();
    if (globalThis.Notification?.permission === 'default' && window.isSecureContext) {
      button(settings, 'Activar avisos en segundo plano', enableNative);
    }
  }
  function refresh() {
    if (!api || currentRefresh) return currentRefresh;
    currentRefresh = api.get('/workflow-decisions').then(({ decisions }) => {
      const next = new Set(decisions.map(key));
      if (seen) for (const item of decisions) if (!seen.has(key(item))) {
        void notify(item);
      }
      seen = next;
      if (JSON.stringify(items) !== JSON.stringify(decisions)) {
        items = decisions;
        render();
      }
    }).catch(() => {}).finally(() => { currentRefresh = undefined; });
    return currentRefresh;
  }
  function init(roomApi, showToast) {
    api = roomApi;
    toast = showToast;
    dialog = element(document.body, 'dialog', '', 'ag-dialog approval-dialog');
    dialog.setAttribute('aria-labelledby', 'approval-heading');
    dialog.innerHTML = '<div class="ag-shell"><header class="ag-head"><h2 id="approval-heading">Aprobaciones</h2></header><div class="approval-list"></div><div class="approval-settings"></div></div>';
    const close = button(dialog.querySelector('header'), 'Cerrar', () => dialog.close());
    close.setAttribute('aria-label', 'Cerrar aprobaciones');
    dialog.addEventListener('close', () => { render(); trigger.focus(); });
    banner = element(document.body, 'aside', '', 'approval-banner');
    banner.hidden = true;
    banner.setAttribute('aria-label', 'Decisión pendiente');
    const header = document.querySelector('.compact-room');
    trigger = button(header, 'Aprobaciones', open);
    trigger.classList.add('approval-trigger');
    trigger.setAttribute('aria-haspopup', 'dialog');
    header.insertBefore(trigger, header.querySelector('#mode-pill'));
    if ('serviceWorker' in navigator) {
      serviceWorker = navigator.serviceWorker.register('/approval-notices-sw.js').catch(() => undefined);
      navigator.serviceWorker.addEventListener('message', event => {
        if (event.data?.agoraApproval) open();
      });
    }
    if (new URLSearchParams(location.search).has('aprobaciones')) open();
    else refresh();
    document.addEventListener('visibilitychange', refresh);
    setInterval(refresh, 12_000);
  }
  window.AgoraApprovals = { init, refresh };
})();
