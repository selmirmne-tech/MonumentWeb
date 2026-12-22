import { child, get } from "firebase/database";
import { usersRestoran } from "../firebase/refs";

const FCM_URL = "https://fcm-server-topaz.vercel.app/api/sendOrderNotification";
const CREDIT_TTL_MS = 2 * 60 * 1000;
const MAX_TRACKED_ORDER_IDS = 300;

const notifiedOrderIds = new Set();
const rtdbCredits = new Map();
const fcmCredits = new Map();

let audioCtx = null;
let audioUnlocked = false;

export const isNewOrderTitle = (title) => {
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

export const isStornoRequestTitle = (title) => {
  if (!title) return false;
  const lower = String(title).trim().toLowerCase();
  return (
    lower.includes("zatražio storn") ||
    lower.includes("zatrazio storn") ||
    lower.includes("zahtjev za storn")
  );
};

export const getDepartmentItemsBody = (order, department) => {
  if (!order?.name) return "";
  const names = String(order.name).split(/\r?\n/);
  const types = Array.isArray(order.itemTypes) ? order.itemTypes : [];
  const matched = [];
  for (let i = 0; i < names.length; i += 1) {
    const name = names[i]?.trim();
    if (!name) continue;
    const type = types.length === 0 ? "food" : types[i] === "drinks" ? "drinks" : "food";
    if (type === department) {
      matched.push(name);
    }
  }
  return matched.length > 0 ? matched.join("\n") : String(order.name || "");
};

const extractWaiterSuffix = (title) => {
  if (!title) return "";
  const t = String(title).trim();
  const lower = t.toLowerCase();
  const prefixes = [
    "nova narudžba od ",
    "nova narudzba od ",
    "new order from ",
    "neue bestellung von ",
    "nouvelle commande de ",
    "porosi e re nga ",
    "nova narudžba",
    "nova narudzba",
    "new order",
    "neue bestellung",
    "nouvelle commande",
    "porosi e re",
  ];
  for (const prefix of prefixes) {
    if (lower.startsWith(prefix)) {
      return t.slice(prefix.length).trim().toLowerCase();
    }
  }
  return lower;
};

const buildSignature = (title, body) => {
  const waiter = extractWaiterSuffix(title);
  const normalizedBody = String(body || "").trim().replace(/\s+/g, " ");
  return `${waiter}\n${normalizedBody}`;
};

const pruneExpiredCredits = (map, now) => {
  for (const [key, entry] of map.entries()) {
    if (now - entry.updatedAt > CREDIT_TTL_MS) {
      map.delete(key);
    }
  }
};

const addCredit = (map, key, now) => {
  const existing = map.get(key);
  if (!existing) {
    map.set(key, { count: 1, updatedAt: now });
  } else {
    existing.count += 1;
    existing.updatedAt = now;
  }
};

const consumeCredit = (map, key) => {
  const existing = map.get(key);
  if (!existing || existing.count <= 0) return false;
  existing.count -= 1;
  if (existing.count <= 0) {
    map.delete(key);
  }
  return true;
};

const trackOrderId = (orderId) => {
  if (!orderId) return;
  if (notifiedOrderIds.size >= MAX_TRACKED_ORDER_IDS) {
    const oldest = notifiedOrderIds.values().next().value;
    if (oldest !== undefined) notifiedOrderIds.delete(oldest);
  }
  notifiedOrderIds.add(orderId);
};

export const markOrderNotifiedFromRtdb = (orderId, title, body) => {
  const now = Date.now();
  pruneExpiredCredits(rtdbCredits, now);
  pruneExpiredCredits(fcmCredits, now);

  if (orderId) {
    if (notifiedOrderIds.has(orderId)) return false;
    trackOrderId(orderId);
  }

  const signature = buildSignature(title, body);
  if (consumeCredit(fcmCredits, signature)) {
    return false;
  }

  addCredit(rtdbCredits, signature, now);
  return true;
};

export const markOrderNotifiedFromFcm = (orderId, title, body) => {
  const now = Date.now();
  pruneExpiredCredits(rtdbCredits, now);
  pruneExpiredCredits(fcmCredits, now);

  if (orderId) {
    if (notifiedOrderIds.has(orderId)) return false;
    trackOrderId(orderId);
  }

  const signature = buildSignature(title, body);
  if (consumeCredit(rtdbCredits, signature)) {
    return false;
  }

  addCredit(fcmCredits, signature, now);
  return true;
};

const getAudioContext = () => {
  if (typeof window === "undefined") return null;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  if (!audioCtx || audioCtx.state === "closed") {
    audioCtx = new Ctx();
  }
  return audioCtx;
};

export const isKitchenAudioUnlocked = () => audioUnlocked;

export const unlockKitchenAudio = async () => {
  try {
    const ctx = getAudioContext();
    if (!ctx) return false;
    if (ctx.state === "suspended") {
      await ctx.resume();
    }
    audioUnlocked = ctx.state === "running";
    return audioUnlocked;
  } catch {
    return false;
  }
};

export const playNewOrderSound = async () => {
  try {
    const ctx = getAudioContext();
    if (!ctx) return false;
    if (ctx.state === "suspended") {
      await ctx.resume();
    }
    if (ctx.state !== "running") return false;
    audioUnlocked = true;

    const now = ctx.currentTime;
    const notes = [
      { freq: 880, start: 0, dur: 0.16 },
      { freq: 1174.66, start: 0.17, dur: 0.28 },
    ];

    for (const note of notes) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(note.freq, now + note.start);
      gain.gain.setValueAtTime(0.001, now + note.start);
      gain.gain.exponentialRampToValueAtTime(0.32, now + note.start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, now + note.start + note.dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + note.start);
      osc.stop(now + note.start + note.dur + 0.02);
    }
    return true;
  } catch {
    return false;
  }
};

export const showSingleWebNotification = async ({
  title,
  body,
  url = "/kitchen",
  tag = "restaurant-order",
}) => {
  try {
    if (
      typeof window === "undefined" ||
      !("Notification" in window) ||
      Notification.permission !== "granted"
    ) {
      return false;
    }

    const safeTitle = String(title || "Nova narudžba").trim();
    const safeBody = String(body || "Imate novu narudžbu").trim();

    if ("serviceWorker" in navigator) {
      try {
        const reg = await navigator.serviceWorker.getRegistration("/firebase-messaging-sw.js")
          || await navigator.serviceWorker.ready;
        if (reg && typeof reg.showNotification === "function") {
          try {
            const existing = await reg.getNotifications({ tag });
            existing.forEach((n) => n.close());
          } catch { }
          await reg.showNotification(safeTitle, {
            body: safeBody,
            icon: "/icon-192.png",
            badge: "/badge.png",
            vibrate: [0, 400, 200, 400],
            tag,
            renotify: true,
            data: { url },
          });
          return true;
        }
      } catch {
        // Fallback to window Notification below
      }
    }

    const notif = new Notification(safeTitle, {
      body: safeBody,
      icon: "/icon-192.png",
      tag,
      renotify: true,
    });
    notif.onclick = () => {
      try {
        window.focus();
        if (url) {
          window.dispatchEvent(
            new CustomEvent("app-navigate-url", { detail: { url } })
          );
        }
      } catch { }
      notif.close();
    };
    return true;
  } catch {
    return false;
  }
};

export const sendNewOrderPush = async (orderData) => {
  try {
    if (!orderData?.orderId) return;
    const types = Array.isArray(orderData.itemTypes) ? orderData.itemTypes : [];
    const hasFood = types.length === 0 || types.some((t) => t !== "drinks");
    const hasDrinks = types.some((t) => t === "drinks");
    if (!hasFood && !hasDrinks) return;

    const waiter = String(orderData.orderPersonName || "").trim();
    const title = waiter ? `Nova narudžba od ${waiter}` : "Nova narudžba";
    const foodBody = hasFood ? getDepartmentItemsBody(orderData, "food") : "";
    const drinksBody = hasDrinks ? getDepartmentItemsBody(orderData, "drinks") : "";

    const usersSnap = await get(usersRestoran());
    if (!usersSnap.exists()) return;

    const sentFoodTokens = new Set();
    const sentDrinkTokens = new Set();
    const requests = [];

    usersSnap.forEach((userSnap) => {
      const val = userSnap.val() || {};
      const titula = val.titula;
      const token = typeof val.fcmToken === "string" ? val.fcmToken.trim() : "";
      if (!token) return;

      if (hasFood && titula === "Kuhinja" && !sentFoodTokens.has(token)) {
        sentFoodTokens.add(token);
        requests.push(
          fetch(FCM_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              token,
              title,
              body: foodBody,
              type: "new_order",
              orderId: orderData.orderId,
              department: "food",
            }),
          }).catch(() => {})
        );
      } else if (hasDrinks && titula === "Sank" && !sentDrinkTokens.has(token)) {
        sentDrinkTokens.add(token);
        requests.push(
          fetch(FCM_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              token,
              title,
              body: drinksBody,
              type: "new_order",
              orderId: orderData.orderId,
              department: "drinks",
            }),
          }).catch(() => {})
        );
      }
    });

    await Promise.allSettled(requests);
  } catch (err) {
    console.warn("NEW_ORDER_PUSH_ERROR", err);
  }
};

export const sendStornoRequestPush = async ({
  waiterId,
  waiterName,
  orderId,
  orderPersonName,
  formattedTotal,
  reason,
}) => {
  try {
    if (!orderId) return;
    const usersSnap = await get(usersRestoran());
    if (!usersSnap.exists()) return;

    const safeWaiterName = String(waiterName || orderPersonName || "Konobar").trim();
    const title = `${safeWaiterName} je zatražio storniranje`;
    const bodyParts = [];
    if (formattedTotal) bodyParts.push(formattedTotal);
    if (reason) bodyParts.push(`Razlog: ${String(reason).trim()}`);
    const body = bodyParts.join(" — ") || "Kliknite za pregled zahtjeva za storniranje.";

    const sentTokens = new Set();
    const requests = [];

    usersSnap.forEach((userSnap) => {
      const val = userSnap.val() || {};
      const titula = val.titula;
      const token = typeof val.fcmToken === "string" ? val.fcmToken.trim() : "";
      if (!token || titula !== "Administrator" || sentTokens.has(token)) return;
      sentTokens.add(token);

      requests.push(
        fetch(FCM_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            token,
            title,
            body,
            type: "storno_request",
            orderId: String(orderId),
            userId: String(waiterId || ""),
            waiterName: safeWaiterName,
          }),
        }).catch(() => {})
      );
    });

    await Promise.allSettled(requests);
  } catch (err) {
    console.warn("STORNO_REQUEST_PUSH_ERROR", err);
  }
};


export const stornoRequestTag = (userId, orderId) =>
  userId && orderId ? `storno-request:${userId}:${orderId}` : "storno-request";

export const dismissStornoRequestNotification = async (userId, orderId) => {
  if (!userId || !orderId || typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.getRegistration("/firebase-messaging-sw.js");
    if (!reg) return;
    const tag = stornoRequestTag(userId, orderId);
    const current = await reg.getNotifications({ tag });
    current.forEach((notification) => notification.close());
    // Older request notifications stored the receipt identifiers in their URL.
    const legacy = await reg.getNotifications({ tag: "storno-request" });
    legacy.forEach((notification) => {
      try {
        const url = new URL(notification.data?.url || "", window.location.origin);
        if (url.searchParams.get("waiter") === String(userId) &&
            url.searchParams.get("orderId") === String(orderId)) notification.close();
      } catch { }
    });
  } catch { }
};

export const sendStornoApprovedPush = async ({ userId, orderId, adminName }) => {
  if (!userId || !orderId) return;
  try {
    const users = await get(usersRestoran());
    const name = String(adminName || "Administrator").trim() || "Administrator";
    const requests = [];
    const sent = new Set();
    users.forEach((user) => {
      const data = user.val() || {};
      const token = typeof data.fcmToken === "string" ? data.fcmToken.trim() : "";
      if (!token || sent.has(token)) return;
      let payload;
      if (user.key === String(userId)) {
        payload = { title: "Vaš restoran", body: `${name} je odobrio storniranje`, type: "storno_approved" };
      } else if (data.titula === "Administrator") {
        payload = { title: "Storniranje završeno", body: "Zahtjev je obrađen", type: "storno_resolved" };
      } else return;
      sent.add(token);
      requests.push(fetch(FCM_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...payload, token, userId: String(userId), orderId: String(orderId) }),
      }).then((response) => {
        if (!response.ok) console.warn("STORNO_PUSH_FAILED", response.status);
      }).catch((err) => console.warn("STORNO_PUSH_ERROR", err)));
    });
    await Promise.allSettled(requests);
  } catch (err) {
    console.warn("STORNO_APPROVED_PUSH_ERROR", err);
  }
};
