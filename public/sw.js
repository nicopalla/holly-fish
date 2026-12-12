self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data.json(); } catch { d = { title: 'Holly Fish', body: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Nuevo pedido', {
    body: d.body || '', icon: '/icon-192.png', badge: '/icon-192.png',
    vibrate: [300, 150, 300, 150, 600], requireInteraction: true, tag: d.title, renotify: true,
    data: { url: d.url || '/cocina.html' },
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = e.notification.data.url;
  e.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const c of list) if (c.url.includes(url) && 'focus' in c) return c.focus();
    return clients.openWindow(url);
  }));
});
