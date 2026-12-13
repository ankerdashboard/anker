/* Service Worker für Anker. Speichert nichts zwischen (immer frische Daten).
   Hier kommen später die Erinnerungen (Push) dazu. */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
