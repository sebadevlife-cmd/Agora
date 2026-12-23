(() => {
  // Avisos: todo lo que espera a una persona. Decisiones de flujos, aprobaciones de herramientas
  // y contingencias (faltan medios, tarea atascada, revisión, denegación, proyecto terminado).
  let api, toast, trigger, dialog, banner, items = [], currentRefresh, serviceWorker;
  let seen, deciding = false;
  const dismissed = new Set();
  const tx = (key, vars) => window.AgoraI18n?.text(key, vars) || key;
  const key = item => item.type + ':' + item.id;
  const actionable = item => item.severity !== 'info';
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
      toast(permission === 'granted' ? tx('alerts.nativeOn') : tx('alerts.nativeSettings'));
    } catch {
      toast(tx('alerts.nativeOff'));
    }
    render();
  }
  async function notify(item) {
    if (!document.hidden || globalThis.Notification?.permission !== 'granted' || !actionable(item)) return;
    const title = 'Ágora · ' + item.roomName;
    const options = {
      body: [item.kindLabel, item.title, item.message].filter(Boolean).join('\n').slice(0, 220),
      tag: 'aviso-' + key(item),
      data: { agoraApproval: true }
    };
    try {
      const registration = await serviceWorker;
      if (registration?.active) {
        await registration.showNotification(title, { ...options, actions: [{ action: 'review', title: tx('alerts.see') }] });
        return;
      }
      const notice = new Notification(title, options);
      notice.onclick = () => { window.focus(); open(); notice.close(); };
    } catch {
      // La bandeja sigue disponible si el sistema no admite avisos nativos.
    }
  }
  function pathFor(item, action) {
    const room = '/rooms/' + encodeURIComponent(item.roomId);
    if (item.type === 'decision') {
      return room + '/runs/' + encodeURIComponent(item.runId) + '/steps/' + encodeURIComponent(item.stepId) + '/' + action;
    }
    if (item.type === 'approval') return room + '/approvals/' + encodeURIComponent(item.id) + '/' + action;
    return room + '/alerts/' + encodeURIComponent(item.id) + '/' + action;
  }
  const DONE = {
    approve: 'alerts.doneApprove', reject: 'alerts.doneReject',
    retry: 'alerts.doneRetry', resolve: 'alerts.doneResolve', dismiss: 'alerts.doneDismiss'
  };
  async function act(item, action) {
    if (deciding) return;
    deciding = true;
    render();
    try {
      await api.post(pathFor(item, action), {});
      await currentRefresh;
      items = items.filter(entry => key(entry) !== key(item));
      toast(tx(DONE[action]));
    } catch (error) {
      toast(error.status === 409 ? tx('alerts.already') : error.message);
    } finally {
      deciding = false;
      render();
      await refresh();
    }
  }
  let reviewing = null;
  function review(item) {
    // Un pedido de herramienta que no salió del chat no tiene nada que mostrar en la conversación:
    // se abre su tarjeta con el origen y los datos completos.
    if (item.type === 'approval' && !item.origin?.messageId) {
      reviewing = key(item);
      if (dialog.open) render(); else open();
      return;
    }
    if (dialog.open) dialog.close();
    document.dispatchEvent(new CustomEvent('agora-open-decision', { detail: {
      roomId: item.roomId,
      messageId: item.origin?.messageId,
      title: item.title,
      message: item.message,
      at: item.at
    }}));
  }
  function actionsFor(parent, item) {
    const actions = element(parent, 'div', '', 'ag-actions');
    button(actions, tx('approval.review'), () => review(item));
    if (!item.canAct) {
      element(parent, 'small', tx('approval.waiting'));
      return;
    }
    const add = (label, action, primary) => { button(actions, tx(label), () => act(item, action), primary).disabled = deciding; };
    if (item.type === 'decision' || item.type === 'approval') {
      add('approval.deny', 'reject');
      add('approval.approve', 'approve', true);
    } else if (item.severity === 'info') {
      add('alerts.ok', 'dismiss', true);
    } else if (item.kind === 'review') {
      add('alerts.sendBack', 'retry');
      add('alerts.approveTask', 'resolve', true);
    } else if (item.request) {
      add('alerts.dismiss', 'dismiss');
      add('alerts.resolved', 'resolve', true);
    } else {
      add('alerts.dismiss', 'dismiss');
      add('alerts.resolved', 'resolve');
      add('alerts.retry', 'retry', true);
    }
  }
  function details(parent, item) {
    const meta = [item.roomName, item.kindLabel, item.assignedTo ? tx('alerts.for', { name: item.assignedTo }) : ''].filter(Boolean);
    element(parent, 'small', meta.join(' · '));
    element(parent, 'h3', item.title);
    if (item.message) {
      // El motivo del vigilante trae una línea por tarea y, debajo, la Evidencia y el Detalle.
      for (const line of String(item.message).split('\n')) {
        const text = line.trim();
        if (!text) continue;
        if (/^(Evidencia|Detalle):/.test(text)) element(parent, 'small', text, 'alert-evidence');
        else element(parent, 'p', text);
      }
    }
    if (item.needed) element(parent, 'p', tx('alerts.needed') + ' ' + item.needed, 'alert-needed');
    if (item.request?.fields?.length) {
      element(parent, 'small', item.request.fields.map(field => field.label || field.name).join(' · '), 'alert-fields');
    }
    if (item.origin) element(parent, 'p', 'Origen: ' + item.origin.label + (item.requestedBy ? ' · ' + item.requestedBy : ''), 'alert-origin');
    if (item.data && Object.keys(item.data).length) {
      const box = element(parent, 'details', '');
      if (reviewing === key(item)) box.open = true;
      element(box, 'summary', tx('approval.data'));
      element(box, 'pre', JSON.stringify(item.data, null, 2));
    }
  }
  function render() {
    const pending = items.filter(actionable).length;
    trigger.textContent = items.length ? tx('approval.title') + ' (' + items.length + ')' : tx('approval.title');
    trigger.classList.toggle('has-decisions', pending > 0);
    const newest = items.findLast(item => actionable(item) && !dismissed.has(key(item)));
    banner.replaceChildren();
    banner.hidden = !newest || dialog.open;
    if (!banner.hidden) {
      details(banner, newest);
      actionsFor(banner, newest);
      button(banner, tx('approval.hide'), () => { dismissed.add(key(newest)); render(); });
    }
    if (!dialog.open) return;
    const body = dialog.querySelector('.approval-list');
    body.replaceChildren();
    if (!items.length) element(body, 'p', tx('approval.empty'));
    for (const item of items) {
      const card = element(body, 'article', '', 'sf-card approval-card alert-' + (item.kind || item.type));
      details(card, item);
      actionsFor(card, item);
      if (reviewing === key(item)) {
        card.classList.add('is-reviewing');
        requestAnimationFrame(() => card.scrollIntoView({ block: 'center' }));
      }
    }
    const settings = dialog.querySelector('.approval-settings');
    settings.replaceChildren();
    if (globalThis.Notification?.permission === 'default' && window.isSecureContext) {
      button(settings, tx('approval.notify'), enableNative);
    }
  }
  function fromDecision(item) {
    return {
      type: 'decision', id: item.runId + ':' + item.stepId, runId: item.runId, stepId: item.stepId,
      roomId: item.roomId, roomName: item.roomName, kindLabel: item.workflowName, title: item.title,
      message: item.message, data: item.inputs, canAct: item.canDecide, at: item.startedAt, severity: 'action'
    };
  }
  function fromAlert(item) {
    const approval = item.source === 'tool_approval';
    const request = approval ? null : (item.request || null);
    return {
      type: approval ? 'approval' : 'alert', id: item.id, kind: item.kind, severity: item.severity,
      roomId: item.roomId, roomName: item.roomName, kindLabel: approval ? tx('alerts.toolApproval') : item.kindLabel,
      title: item.title, message: item.reason, needed: request?.question || item.needed, data: approval ? item.args : null,
      canAct: item.canAct, at: item.createdAt, origin: item.origin || null, requestedBy: item.requestedBy || '',
      request, assignedTo: item.assignedTo || ''
    };
  }
  function refresh() {
    if (!api || currentRefresh) return currentRefresh;
    currentRefresh = Promise.all([
      api.get('/workflow-decisions').then(({ decisions }) => decisions.map(fromDecision)).catch(() => []),
      api.get('/alerts').then(({ alerts }) => alerts.map(fromAlert)).catch(() => [])
    ]).then(([decisions, alerts]) => {
      const next = [...decisions, ...alerts].sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')));
      if (seen) for (const item of next) if (!seen.has(key(item))) void notify(item);
      seen = new Set(next.map(key));
      if (JSON.stringify(items) !== JSON.stringify(next)) {
        items = next;
        render();
        document.dispatchEvent(new Event('agora-approvals-updated'));
      }
    }).catch(() => {}).finally(() => { currentRefresh = undefined; });
    return currentRefresh;
  }
  function pending(roomId) {
    return items.filter(item => item.roomId === roomId && ['decision', 'approval'].includes(item.type));
  }
  function reviewPending(id) {
    const item = items.find(item => key(item) === id);
    if (item) review(item);
  }
  function init(roomApi, showToast) {
    api = roomApi;
    toast = showToast;
    dialog = element(document.body, 'dialog', '', 'ag-dialog approval-dialog');
    dialog.setAttribute('aria-labelledby', 'approval-heading');
    dialog.innerHTML = '<div class="ag-shell"><header class="ag-head"><h2 id="approval-heading"></h2></header><div class="approval-list"></div><div class="approval-settings"></div></div>';
    dialog.querySelector('#approval-heading').textContent = tx('approval.title');
    const close = button(dialog.querySelector('header'), tx('approval.close'), () => dialog.close());
    close.setAttribute('aria-label', tx('approval.closeLabel'));
    dialog.addEventListener('close', () => { render(); trigger.focus(); });
    banner = element(document.body, 'aside', '', 'approval-banner');
    banner.hidden = true;
    banner.setAttribute('aria-label', tx('approval.banner'));
    const header = document.querySelector('.compact-room');
    trigger = button(header, tx('approval.title'), open);
    trigger.classList.add('approval-trigger');
    trigger.setAttribute('aria-haspopup', 'dialog');
    header.insertBefore(trigger, header.querySelector('#mode-pill'));
    if ('serviceWorker' in navigator) {
      serviceWorker = navigator.serviceWorker.register('/approval-notices-sw.js').catch(() => undefined);
      navigator.serviceWorker.addEventListener('message', event => {
        if (event.data?.agoraApproval) open();
      });
    }
    const params = new URLSearchParams(location.search);
    if (params.has('avisos') || params.has('aprobaciones')) open();
    else refresh();
    document.addEventListener('visibilitychange', refresh);
    setInterval(refresh, 12_000);
  }
  function paint() {
    if (!trigger) return;
    const heading = dialog?.querySelector('#approval-heading');
    if (heading) heading.textContent = tx('approval.title');
    banner?.setAttribute('aria-label', tx('approval.banner'));
    render();
  }
  window.AgoraApprovals = { init, refresh, paint, pending, reviewPending };
})();
