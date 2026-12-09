self.addEventListener('notificationclick', event => {
  if (!event.notification.data?.agoraApproval) return;
  event.notification.close();
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const app = windows.find(client => new URL(client.url).pathname === '/');
    if (app) {
      await app.focus();
      app.postMessage({ agoraApproval: true });
    } else {
      await self.clients.openWindow('/?aprobaciones');
    }
  })());
});
