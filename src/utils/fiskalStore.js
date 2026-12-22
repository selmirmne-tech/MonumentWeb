// Durable multi-record local recovery store (IndexedDB) for fiscalization & fiscal storno.
//
// IMPORTANT: This is NOT an offline issuance queue for unreachable VG Cloud.
// It strictly exists to:
//   1. Persist in-flight attempt metadata BEFORE calling POST /invoices or DELETE /invoices/{id}.
//   2. Persist the VG eFiskal response IMMEDIATELY upon arrival (before Firebase update),
//      so a failed Firebase write NEVER loses invoiceId or triggers duplicate issuance.

const DB_NAME = "mountainview_fiskal_recovery";
const DB_VERSION = 1;
const STORE_NAME = "records";

const MEMORY_FALLBACK = new Map();

const openDb = () =>
  new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB nije dostupan."));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: "key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("Greška pri otvaranju IndexedDB."));
  });

export const makeRecoveryKey = (kind, waiterUid, orderId) =>
  `${kind}:${String(waiterUid || "")}:${String(orderId || "")}`;

export const saveRecoveryRecord = async (record) => {
  if (!record?.key) return;
  const payload = { ...record, updatedAt: Date.now() };
  MEMORY_FALLBACK.set(record.key, payload);
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(payload);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Best-effort localStorage mirror so data still survives tab reload if IDB is blocked.
    try {
      const all = JSON.parse(localStorage.getItem("fiskal_recovery_fallback") || "{}");
      all[record.key] = payload;
      localStorage.setItem("fiskal_recovery_fallback", JSON.stringify(all));
    } catch { /* ignore */ }
  }
};

export const getRecoveryRecord = async (key) => {
  if (!key) return null;
  try {
    const db = await openDb();
    const res = await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    if (res) return res;
  } catch { /* fallback below */ }

  if (MEMORY_FALLBACK.has(key)) return MEMORY_FALLBACK.get(key);
  try {
    const all = JSON.parse(localStorage.getItem("fiskal_recovery_fallback") || "{}");
    return all[key] || null;
  } catch {
    return null;
  }
};

export const deleteRecoveryRecord = async (key) => {
  if (!key) return;
  MEMORY_FALLBACK.delete(key);
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch { /* fallback below */ }

  try {
    const all = JSON.parse(localStorage.getItem("fiskal_recovery_fallback") || "{}");
    if (key in all) {
      delete all[key];
      localStorage.setItem("fiskal_recovery_fallback", JSON.stringify(all));
    }
  } catch { /* ignore */ }
};

export const listRecoveryRecords = async () => {
  const byKey = new Map();
  try {
    const db = await openDb();
    const rows = await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
    db.close();
    rows.forEach((r) => {
      if (r?.key) byKey.set(r.key, r);
    });
  } catch { /* fallback below */ }

  try {
    const all = JSON.parse(localStorage.getItem("fiskal_recovery_fallback") || "{}");
    Object.values(all).forEach((r) => {
      if (r?.key && !byKey.has(r.key)) byKey.set(r.key, r);
    });
  } catch { /* ignore */ }

  MEMORY_FALLBACK.forEach((r, k) => {
    if (!byKey.has(k)) byKey.set(k, r);
  });

  return [...byKey.values()].sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
};
