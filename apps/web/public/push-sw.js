// Shows T3 Code's thread alerts while the app is in the background. It has no fetch handler,
// so it never caches or intercepts the app's requests.

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  event.waitUntil(
    (async () => {
      let message;
      try {
        message = event.data.json();
      } catch {
        return;
      }
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      // An open, focused app already shows the alert in its own UI.
      if (windows.some((client) => client.focused && client.visibilityState === "visible")) return;
      await self.registration.showNotification(message.title, {
        body: message.body,
        tag: message.tag,
        renotify: true,
        icon: "/icon-192x192.png",
        badge: "/favicon-32x32.png",
        data: { path: message.path },
      });
    })(),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const path = event.notification.data?.path ?? "/";
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const client = windows[0];
      if (client === undefined) {
        await self.clients.openWindow(path);
        return;
      }
      await client.focus();
      // The app navigates itself, so an open session is kept instead of a full reload.
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Client.postMessage takes no target origin.
      client.postMessage({ type: "t3code:open-path", path });
    })(),
  );
});
