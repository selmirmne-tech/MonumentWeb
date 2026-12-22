// firebase-messaging-sw.js
// STAVI U /public FOLDER

importScripts(
  "https://www.gstatic.com/firebasejs/10.7.1/firebase-app-compat.js"
);

importScripts(
  "https://www.gstatic.com/firebasejs/10.7.1/firebase-messaging-compat.js"
);

// =====================================================
// FIREBASE CONFIG
// =====================================================

firebase.initializeApp({
  apiKey: "AIzaSyBWGQRZrfSPBHGbitbpaV6-DDOxd6ZR2hs",
  authDomain: "cool-kit-330117.firebaseapp.com",
  databaseURL:
    "https://cool-kit-330117-default-rtdb.europe-west1.firebasedatabase.app",
  projectId: "cool-kit-330117",
  storageBucket: "cool-kit-330117.appspot.com",
  messagingSenderId: "592038495876",
  appId:
    "1:592038495876:android:eb9386450b4ac1c66ba4d1",
});

// =====================================================
// MESSAGING
// =====================================================

const messaging = firebase.messaging();

const isNewOrderTitle = (title) => {
  if (!title) return false;
  const lower = String(title).trim().toLowerCase();
  return (
    lower.startsWith("nova narudžba") ||
    lower.startsWith("nova narudzba") ||
    lower.startsWith("new order") ||
    lower.startsWith("neue bestellung") ||
    lower.startsWith("nouvelle commande") ||
    lower.startsWith("porosi e re")
  );
};

const isStornoRequestTitle = (title) => {
  if (!title) return false;
  const lower = String(title).trim().toLowerCase();
  return (
    lower.includes("zatražio storn") ||
    lower.includes("zatrazio storn") ||
    lower.includes("zahtjev za storn")
  );
};

const buildStornoUrl = (data) => {
  const waiterId = String(data?.userId || "").trim();
  const orderId = String(data?.orderId || "").trim();
  const params = new URLSearchParams();
  if (waiterId) params.set("waiter", waiterId);
  if (orderId) params.set("orderId", orderId);
  if (!waiterId && !orderId) params.set("stornoRequest", "1");
  return `/konobari?${params.toString()}`;
};

// =====================================================
// BACKGROUND PUSH
// =====================================================

messaging.onBackgroundMessage((payload) => {
  console.log(
    "[firebase-messaging-sw.js] Background:",
    payload
  );

  const title =
    payload?.data?.title ||
    payload?.notification?.title ||
    "Nova narudžba";

  const body =
    payload?.data?.body ||
    payload?.notification?.body ||
    "Imate novu narudžbu";

  const userId = String(payload?.data?.userId || "");
  const orderId = String(payload?.data?.orderId || "");
  if (payload?.data?.type === "storno_resolved") {
    if (!userId || !orderId) return;
    return self.registration.getNotifications().then((notifications) => {
      notifications.forEach((notification) => {
        if (notification.tag === `storno-request:${userId}:${orderId}`) {
          notification.close();
        } else if (notification.tag === "storno-request") {
          try {
            const url = new URL(notification.data?.url || "", self.location.origin);
            if (url.searchParams.get("waiter") === userId &&
                url.searchParams.get("orderId") === orderId) notification.close();
          } catch { }
        }
      });
    });
  }
  const isNewOrder =
    payload?.data?.type === "new_order" ||
    isNewOrderTitle(title);

  const isStornoRequest =
    payload?.data?.type === "storno_request" ||
    isStornoRequestTitle(title);

  const targetUrl = isNewOrder
    ? "/kitchen"
    : isStornoRequest
      ? buildStornoUrl(payload?.data)
      : "/Racuni";

  const tag = isStornoRequest
    ? (userId && orderId ? `storno-request:${userId}:${orderId}` : "storno-request")
    : payload?.data?.type === "storno_approved" ? `storno-approved:${orderId}` : "restaurant-order";

  return self.clients
    .matchAll({
      type: "window",
      includeUncontrolled: true,
    })
    .then(async (windowClients) => {
      if (isNewOrder) {
        // Nove narudžbe se oglašavaju SAMO kada je korisnik na ekranu kuhinje (/kitchen)
        const kitchenVisible = windowClients.some(
          (client) =>
            client.url.includes("/kitchen") &&
            client.visibilityState === "visible"
        );
        if (!kitchenVisible) {
          return;
        }
      }

      if (payload?.data?.type === "storno_approved" && userId && orderId) {
        const requests = await self.registration.getNotifications({ tag: `storno-request:${userId}:${orderId}` });
        requests.forEach((notification) => notification.close());
        const legacy = await self.registration.getNotifications({ tag: "storno-request" });
        legacy.forEach((notification) => {
          try {
            const url = new URL(notification.data?.url || "", self.location.origin);
            if (url.searchParams.get("waiter") === userId &&
                url.searchParams.get("orderId") === orderId) notification.close();
          } catch { }
        });
      }
      try {
        const existing = await self.registration.getNotifications({ tag });
        existing.forEach((n) => n.close());
      } catch (_) {}

      return self.registration.showNotification(title, {
        body,
        icon: "/icon-192.png",
        badge: "/badge.png",
        vibrate: [0, 400, 200, 400],
        requireInteraction: true,
        tag,
        renotify: true,
        data: {
          url: targetUrl,
        },
      });
    });
});

// =====================================================
// CLICK NOTIFICATION
// =====================================================

self.addEventListener(
  "notificationclick",
  function (event) {
    event.notification.close();

    const urlToOpen =
      event.notification?.data?.url || "/kitchen";

    event.waitUntil(
      clients
        .matchAll({
          type: "window",
          includeUncontrolled: true,
        })
        .then(async (windowClients) => {
          for (const client of windowClients) {
            if (
              client.url.includes(urlToOpen) &&
              "focus" in client
            ) {
              return client.focus();
            }
          }

          for (const client of windowClients) {
            if (client.url.startsWith(self.location.origin) && "navigate" in client) {
              const navigated = await client.navigate(urlToOpen);
              if (navigated && "focus" in navigated) {
                return navigated.focus();
              }
            }
          }

          if (clients.openWindow) {
            return clients.openWindow(urlToOpen);
          }
        })
    );
  }
);