// Shows a phone notification when the server pushes one. The push carries no text; it is fetched here.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('push', e => {
  e.waitUntil((async () => {
    let title = 'New activity in the CRM', body = 'Open the app to see it.';
    try {
      const r = await fetch('/api/notice', { credentials: 'same-origin' });
      if (r.ok) { const j = await r.json(); if (j.title) { title = j.title; body = j.body || ''; } }
    } catch (err) { /* keep the generic text */ }
    await self.registration.showNotification(title, { body, icon: '/icon-192.png', badge: '/icon-192.png' });
  })());
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) if ('focus' in c) return c.focus();
    return self.clients.openWindow('/');
  })());
});
