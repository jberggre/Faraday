// Shows a paired phone that something is waiting. The push carries nothing, so the words are these and only these.
self.addEventListener("push", (event) => {
  event.waitUntil(self.registration.showNotification("Faraday", { body: "Faraday is waiting for you.", tag: "faraday", renotify: true, icon: "/favicon.svg" }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((open) => (open[0] ? open[0].focus() : self.clients.openWindow("/"))),
  );
});
