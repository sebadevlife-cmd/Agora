(() => {
  let api, toast, trigger, dialog, banner, items = [], currentRefresh, serviceWorker;
  let seen, deciding = false;
  const bannerDurationMs = 7000;
  const bannerFadeMs = 200;
  let bannerKey, bannerTimer, bannerFadeTimer;
  const dismissed = new Set();
  const tx = (key) => window.AgoraI18n?.text(key) || key;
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
    button(actions, tx('approval.review'), () => review(item));
    if (!item.canDecide) {
      element(parent, 'small', tx('approval.waiting'));
      return;
    }
    button(actions, tx('approval.deny'), () => decide(item, 'reject')).disabled = deciding;
    button(actions, tx('approval.approve'), () => decide(item, 'approve'), true).disabled = deciding;
  }
  function decisionDetails(parent, item) {
    element(parent, 'small', item.roomName + ' · ' + item.workflowName);
    element(parent, 'h3', item.title);
    if (item.message) element(parent, 'p', item.message);
    if (Object.keys(item.inputs).length) {
      const details = element(parent, 'details', '');
      element(details, 'summary', tx('approval.data'));
      element(details, 'pre', JSON.stringify(item.inputs, null, 2));
    }
  }
  function resetBanner() {
    clearTimeout(bannerTimer);
    clearTimeout(bannerFadeTimer);
    bannerKey = undefined;
    banner.classList.remove('is-fading');
    banner.inert = false;
  }
  function renderBanner() {
    const active = items.find(item => key(item) === bannerKey && !dismissed.has(bannerKey));
    const next = dialog.open ? null : active ?? items.findLast(item => !dismissed.has(key(item)));
    if (!next) {
      if (dialog.open && bannerKey) dismissed.add(bannerKey);
      resetBanner();
      banner.hidden = true;
      return;
    }
    const nextKey = key(next);
    if (bannerKey !== nextKey) {
      resetBanner();
      bannerKey = nextKey;
      bannerTimer = setTimeout(() => {
        const dismiss = () => { dismissed.add(nextKey); render(); };
        if (banner.contains(document.activeElement)) trigger.focus();
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
          dismiss();
          return;
        }
        banner.inert = true;
        banner.classList.add('is-fading');
        bannerFadeTimer = setTimeout(dismiss, bannerFadeMs);
      }, bannerDurationMs);
    }
    banner.hidden = false;
    banner.replaceChildren();
    decisionDetails(banner, next);
    actionsFor(banner, next);
    button(banner, tx('approval.hide'), () => { dismissed.add(nextKey); render(); });
  }
  function render() {
    trigger.textContent = items.length ? tx('approval.title') + ' (' + items.length + ')' : tx('approval.title');
    trigger.classList.toggle('has-decisions', items.length > 0);
    renderBanner();
    if (!dialog.open) return;
    const body = dialog.querySelector('.approval-list');
    body.replaceChildren();
    if (!items.length) element(body, 'p', tx('approval.empty'));
    for (const item of items) {
      const card = element(body, 'article', '', 'sf-card approval-card');
      decisionDetails(card, item);
      actionsFor(card, item);
    }
    const settings = dialog.querySelector('.approval-settings');
    settings.replaceChildren();
    if (globalThis.Notification?.permission === 'default' && window.isSecureContext) {
      button(settings, tx('approval.notify'), enableNative);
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
    if (new URLSearchParams(location.search).has('aprobaciones')) open();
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
  window.AgoraApprovals = { init, refresh, paint };
})();
