import { child, get, runTransaction, set, update } from "firebase/database";
import {
  completeOrderRef,
  fiskalSettingsRef,
  menuItemRef,
  usersRestoran,
} from "../firebase/refs";
import * as N from "../firebase/nodes";
import {
  CLAIM_STALE_MS,
  FISCAL_STATUS,
  FISCAL_STORNO_STATUS,
  buildClientRef,
  buildFirebaseCorrectiveFields,
  buildFirebaseFiscalFields,
  mapVgCorrectiveResponse,
  mapVgInvoiceResponse,
  matchInvoiceCandidate,
  matchesClientRef,
  resolveFiscalStatus,
  resolveFiscalStornoStatus,
} from "./fiskalState";
import {
  deleteRecoveryRecord,
  getRecoveryRecord,
  listRecoveryRecords,
  makeRecoveryKey,
  saveRecoveryRecord,
} from "./fiskalStore";

export const DEFAULT_CLOUD_BASE_URL = "https://pos.fiskalizacija.me/api";

const READ_TIMEOUT_MS = 15000;
const WRITE_TIMEOUT_MS = 35000;

const DEVICE_OWNER_ID = (() => {
  try {
    const key = "mv_fiskal_device_id";
    let id = localStorage.getItem(key);
    if (!id) {
      id = `WEB-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      localStorage.setItem(key, id);
    }
    return id;
  } catch {
    return `WEB-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }
})();

export const taxRateForLabel = (label) => {
  switch (String(label || "").trim()) {
    case "VAT_21":
      return 21.0;
    case "VAT_7":
      return 7.0;
    default:
      return 0.0;
  }
};

export const isValidTaxLabel = (label) => {
  const clean = String(label || "").trim();
  return (
    clean === "VAT_21" ||
    clean === "VAT_7" ||
    clean === "VAT_0" ||
    clean === "VAT_NO" ||
    clean.startsWith("VAT_CL")
  );
};

const round2 = (value) => Math.round((Number(value) || 0) * 100) / 100;

const cleanBaseUrl = (url) => {
  let clean = String(url || "").trim();
  while (clean.endsWith("/")) clean = clean.slice(0, -1);
  return clean || DEFAULT_CLOUD_BASE_URL;
};

const buildHeaders = (cfg, withBody = false) => {
  const headers = {
    Authorization: `Bearer ${cfg.apiKey}`,
  };
  if (cfg.serialNumber) {
    headers["X-Teron-SerialNumber"] = cfg.serialNumber;
  }
  if (withBody) {
    headers["Content-Type"] = "application/json; charset=UTF-8";
  }
  return headers;
};

class FiskalHttpError extends Error {
  constructor(message, { status = 0, isTimeout = false, isNetwork = false, rawBody = "" } = {}) {
    super(message);
    this.name = "FiskalHttpError";
    this.status = status;
    this.isTimeout = isTimeout;
    this.isNetwork = isNetwork;
    this.rawBody = rawBody;
  }
}

const isDefinitiveClientRejection = (err) =>
  err instanceof FiskalHttpError &&
  err.status >= 400 &&
  err.status < 500 &&
  err.status !== 408 &&
  err.status !== 429;

const isUncertainOutcomeError = (err) => {
  if (!(err instanceof FiskalHttpError)) return true;
  if (err.isTimeout || err.isNetwork) return true;
  if (err.status === 0 || err.status === 408 || err.status === 429 || err.status >= 500) {
    return true;
  }
  return false;
};

const parseApiError = async (resp) => {
  let text;
  try {
    text = await resp.text();
  } catch {
    return { msg: `VG eFiskal greška HTTP ${resp.status}`, rawBody: "" };
  }
  if (text) {
    try {
      const json = JSON.parse(text);
      const msg = json?.message || json?.error;
      const details = json?.details ? ` (${json.details})` : "";
      if (msg) return { msg: `VG eFiskal (${resp.status}): ${msg}${details}`, rawBody: text };
    } catch {
      // plain text error
    }
    return { msg: `VG eFiskal (${resp.status}): ${text}`, rawBody: text };
  }
  return { msg: `VG eFiskal greška HTTP ${resp.status}`, rawBody: "" };
};

const requestJson = async (cfg, path, { method = "GET", body, timeoutMs = READ_TIMEOUT_MS } = {}) => {
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    throw new FiskalHttpError(
      "Nema internet konekcije. Fiskalizacija nije moguća dok se veza sa VG eFiskal servisom ne uspostavi.",
      { status: 0, isNetwork: true }
    );
  }

  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(`${cfg.baseUrl}${path}`, {
      method,
      headers: buildHeaders(cfg, body !== undefined),
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    if (!resp.ok) {
      const parsed = await parseApiError(resp);
      throw new FiskalHttpError(parsed.msg, { status: resp.status, rawBody: parsed.rawBody });
    }
    const text = await resp.text();
    return text ? JSON.parse(text) : {};
  } catch (err) {
    if (err instanceof FiskalHttpError) throw err;
    if (err?.name === "AbortError") {
      throw new FiskalHttpError(
        "Isteklo je vrijeme čekanja odgovora od VG eFiskal servisa.",
        { status: 0, isTimeout: true }
      );
    }
    throw new FiskalHttpError(
      "Mrežna ili CORS greška prilikom poziva VG eFiskal servisa iz browsera. Provjerite konekciju ili koristite Android aplikaciju / proxy.",
      { status: 0, isNetwork: true }
    );
  } finally {
    globalThis.clearTimeout(timer);
  }
};

const loadConfig = async () => {
  const snap = await get(fiskalSettingsRef());
  const val = snap.val() || {};
  return {
    baseUrl: cleanBaseUrl(val.baseUrl),
    apiKey: String(val.apiKey || "").trim(),
    serialNumber: String(val.serialNumber || "").trim(),
    defaultOperatorUuid: String(val.defaultOperatorUuid || "").trim(),
  };
};

const ensureConfig = async () => {
  const cfg = await loadConfig();
  if (!cfg.apiKey || !cfg.serialNumber) {
    throw new Error(
      "Fiskalizacija nije podešena. Administrator mora unijeti API ključ i serijski broj."
    );
  }
  return cfg;
};

const fetchOperators = async (cfg) => {
  const arr = await requestJson(cfg, "/users");
  if (!Array.isArray(arr)) return [];
  return arr
    .filter((o) => o && o.uuid)
    .map((o) => ({
      uuid: String(o.uuid),
      name: String(o.name || "Operater"),
      operatorCode: String(o.operatorCode || ""),
    }));
};

const resolveOperatorUuid = async (cfg, waiterUid) => {
  if (waiterUid) {
    try {
      const opSnap = await get(
        child(child(usersRestoran(), String(waiterUid)), "fiskalOperatorUuid")
      );
      const userOp = String(opSnap.val() || "").trim();
      if (userOp) return userOp;
    } catch {
      // fallback below
    }
  }
  if (cfg.defaultOperatorUuid) return cfg.defaultOperatorUuid;
  const ops = await fetchOperators(cfg);
  if (!ops.length) {
    throw new Error("U VG eFiskal sistemu nije pronađen nijedan operater.");
  }
  return ops[0].uuid;
};

const resolveAndValidateItems = async (order) => {
  const raw = Array.isArray(order?.[N.FISKAL_ITEMS])
    ? order[N.FISKAL_ITEMS]
    : order?.[N.FISKAL_ITEMS] && typeof order[N.FISKAL_ITEMS] === "object"
      ? Object.values(order[N.FISKAL_ITEMS])
      : [];

  if (!raw.length) {
    throw new Error(
      "Ovaj račun nema sačuvanu strukturu artikala (stari račun) i ne može se fiskalizovati."
    );
  }

  const resolved = [];
  const missingTaxNames = [];

  for (const src of raw) {
    const item = {
      menuItemId: String(src?.menuItemId || ""),
      menuNode: String(src?.menuNode || N.MENU_PODACI),
      name: String(src?.name || ""),
      uom: String(src?.uom || "kom").trim() || "kom",
      taxLabel: String(src?.taxLabel || "").trim(),
      taxRate: src?.taxRate !== undefined ? Number(src.taxRate) : undefined,
      unitPrice: round2(src?.unitPrice),
      quantity: Math.max(1, Number(src?.quantity) || 1),
      totalAmount: round2(src?.totalAmount),
      fiskalArticleUuid: String(src?.fiskalArticleUuid || "").trim(),
    };

    if (!isValidTaxLabel(item.taxLabel) && item.menuItemId) {
      const menuSnap = await get(menuItemRef(item.menuNode, item.menuItemId));
      if (menuSnap.exists()) {
        const val = menuSnap.val() || {};
        const menuLabel = String(val[N.MENU_TAX_LABEL] || "").trim();
        if (isValidTaxLabel(menuLabel)) {
          item.taxLabel = menuLabel;
          item.taxRate =
            val[N.MENU_TAX_RATE] !== undefined
              ? Number(val[N.MENU_TAX_RATE])
              : taxRateForLabel(menuLabel);
        }
        if (val[N.MENU_UOM]) item.uom = String(val[N.MENU_UOM]).trim() || "kom";
        if (val[N.MENU_FISKAL_UUID]) {
          item.fiskalArticleUuid = String(val[N.MENU_FISKAL_UUID]).trim();
        }
      }
    }

    if (!isValidTaxLabel(item.taxLabel)) {
      const labelName = item.name || "Nepoznat artikal";
      if (!missingTaxNames.includes(labelName)) {
        missingTaxNames.push(labelName);
      }
    }
    resolved.push(item);
  }

  if (missingTaxNames.length) {
    throw new Error(
      `Sljedeći artikli nemaju podešenu PDV stopu u meniju: ${missingTaxNames.join(", ")}. Administrator mora prvo unijeti PDV stopu u Meniju.`
    );
  }

  return resolved;
};

// IMPORTANT: Do NOT blindly create a new article if /articles/search failed due to network/5xx error!
const ensureArticleUuid = async (cfg, item) => {
  if (item.fiskalArticleUuid) return item.fiskalArticleUuid;

  const matches = await requestJson(cfg, "/articles/search", {
    method: "POST",
    body: {
      filter: {
        type: "AND",
        conditions: [
          {
            property: "name",
            op: "==",
            value: item.name,
          },
        ],
      },
      limit: 10,
    },
  });

  let foundUuid = "";
  if (Array.isArray(matches)) {
    const hit = matches.find((m) => m && m.label === item.taxLabel && m.uuid);
    if (hit) foundUuid = String(hit.uuid);
  }

  if (!foundUuid) {
    const created = await requestJson(cfg, "/articles", {
      method: "POST",
      body: {
        name: item.name,
        uom: item.uom,
        price: round2(item.unitPrice),
        label: item.taxLabel,
        taxRate: Number.isFinite(item.taxRate)
          ? item.taxRate
          : taxRateForLabel(item.taxLabel),
      },
    });
    foundUuid = String(created?.uuid || "");
  }

  if (!foundUuid) {
    throw new Error(`Nije moguće dobiti UUID artikla za: ${item.name}`);
  }

  if (item.menuItemId) {
    try {
      await set(
        child(menuItemRef(item.menuNode, item.menuItemId), N.MENU_FISKAL_UUID),
        foundUuid
      );
    } catch {
      // Cache write failure should not block fiscalization
    }
  }

  return foundUuid;
};

export const base64PdfToBlobUrl = (pdfBase64) => {
  const clean = String(pdfBase64 || "").replace(/\s+/g, "");
  const byteChars = atob(clean);
  const byteNumbers = new Array(byteChars.length);
  for (let i = 0; i < byteChars.length; i += 1) {
    byteNumbers[i] = byteChars.charCodeAt(i);
  }
  const blob = new Blob([new Uint8Array(byteNumbers)], { type: "application/pdf" });
  return URL.createObjectURL(blob);
};

const safePdfUrl = (resp) => {
  try {
    const pdfBase64 = String(resp?.invoiceImagePdfBase64 || "");
    if (!pdfBase64 || pdfBase64.toLowerCase() === "null") return "";
    return base64PdfToBlobUrl(pdfBase64);
  } catch {
    return "";
  }
};

export const testConnectionAndLoadOperators = async ({ baseUrl, apiKey, serialNumber }) => {
  const cfg = {
    baseUrl: cleanBaseUrl(baseUrl),
    apiKey: String(apiKey || "").trim(),
    serialNumber: String(serialNumber || "").trim(),
  };
  if (!cfg.apiKey || !cfg.serialNumber) {
    throw new Error("Unesite i serijski broj i API ključ.");
  }
  const status = await requestJson(cfg, "/status");
  if (status?.isConfigured === false) {
    throw new Error("VG eFiskal instanca nije konfigurisana na serveru.");
  }
  return fetchOperators(cfg);
};

export const fetchSystemStatus = async () => {
  const cfg = await ensureConfig();
  return requestJson(cfg, "/status");
};

export const registerInitialDeposit = async ({ operatorUuid, amount }) => {
  const cfg = await ensureConfig();
  const userUuid = operatorUuid || (await resolveOperatorUuid(cfg, null));
  await requestJson(cfg, "/deposits/initial", {
    method: "POST",
    body: {
      userUuid,
      amount: round2(Math.max(0, Number(amount) || 0)),
    },
  });
};

export const fetchInvoiceCopyPdfUrl = async (invoiceId) => {
  const cfg = await ensureConfig();
  const resp = await requestJson(cfg, `/invoices/${invoiceId}/copy`, {
    method: "POST",
    body: {
      print: false,
      receiptLayout: "Slip",
      receiptImageFormat: "Pdf",
      renderReceiptImage: true,
    },
  });
  const pdfBase64 = String(resp?.invoiceImagePdfBase64 || "");
  if (!pdfBase64 || pdfBase64.toLowerCase() === "null") {
    throw new Error("Server nije vratio PDF sliku računa.");
  }
  return base64PdfToBlobUrl(pdfBase64);
};

export const fetchInvoiceById = async (invoiceId) => {
  const cfg = await ensureConfig();
  return requestJson(cfg, `/invoices/${invoiceId}`);
};

export const fetchLastInvoice = async () => {
  const cfg = await ensureConfig();
  return requestJson(cfg, "/invoices/last");
};

export const searchInvoices = async (filter = {}) => {
  const cfg = await ensureConfig();
  const resp = await requestJson(cfg, "/invoices/search", {
    method: "POST",
    body: filter,
  });
  return Array.isArray(resp) ? resp : [];
};

const extractInvoiceResponse = (wrapperOrResp) =>
  wrapperOrResp?.invoiceResponse && typeof wrapperOrResp.invoiceResponse === "object"
    ? wrapperOrResp.invoiceResponse
    : wrapperOrResp;

/**
 * Flushes any VG eFiskal responses that arrived and were saved locally in IndexedDB
 * before Firebase update failed. NEVER calls POST /invoices or DELETE /invoices/{id}.
 */
export const flushUnsyncedLocalRecords = async () => {
  const records = await listRecoveryRecords();
  let syncedCount = 0;

  for (const rec of records) {
    if (rec?.phase !== "RESPONSE_UNSYNCED" || !rec.waiterUid || !rec.orderId || !rec.firebaseFields) {
      continue;
    }
    try {
      await update(completeOrderRef(rec.waiterUid, rec.orderId), rec.firebaseFields);
      await deleteRecoveryRecord(rec.key);
      syncedCount += 1;
    } catch {
      // Keep locally until Firebase is reachable again.
    }
  }
  return syncedCount;
};

/**
 * Checks status of an existing VG invoice by invoiceId (GET /api/invoices/{invoiceId}).
 * NEVER calls POST /api/invoices.
 */
export const checkPendingInvoiceStatus = async ({ waiterUid, order }) => {
  const orderId = String(order?.id || order?.orderId || "");
  const invoiceId = Number(order?.fiskalInvoiceId || 0);
  if (!waiterUid || !orderId || invoiceId <= 0) {
    throw new Error("Račun nema sačuvan VG invoiceId za provjeru statusa.");
  }

  const recoveryKey = makeRecoveryKey("issue", waiterUid, orderId);
  const cfg = await ensureConfig();
  const wrapper = await requestJson(cfg, `/invoices/${invoiceId}`);
  const invResp = extractInvoiceResponse(wrapper);
  const mapped = mapVgInvoiceResponse(invResp);

  const fiscalFields = buildFirebaseFiscalFields(mapped, {
    paymentType: order?.fiskalPaymentType,
    clientRef: order?.fiskalClientRef || buildClientRef(orderId),
  });

  await saveRecoveryRecord({
    key: recoveryKey,
    kind: "issue",
    phase: "RESPONSE_UNSYNCED",
    waiterUid,
    orderId,
    invoiceId: mapped.invoiceId,
    firebaseFields: fiscalFields,
  });

  await update(completeOrderRef(waiterUid, orderId), fiscalFields);
  await deleteRecoveryRecord(recoveryKey);

  return { status: mapped.status, fiscalFields, mapped };
};

/**
 * Reconciles an UNKNOWN / stale-claim issuance against VG eFiskal using:
 *   1. Local recovery store (in case VG response already arrived locally before Firebase write failed)
 *   2. GET /api/invoices/last (explicitly recommended by VG docs)
 *   3. POST /api/invoices/search (by note clientRef + date/amount/operator)
 *
 * NEVER calls POST /api/invoices!
 */
export const reconcileUnknownInvoice = async ({ waiterUid, order }) => {
  const orderId = String(order?.id || order?.orderId || "");
  if (!waiterUid || !orderId) {
    throw new Error("Račun nije validan.");
  }

  const recoveryKey = makeRecoveryKey("issue", waiterUid, orderId);
  const localRec = await getRecoveryRecord(recoveryKey);

  // 1. If local recovery store already has the VG response, just sync it to Firebase!
  if (localRec?.phase === "RESPONSE_UNSYNCED" && localRec.firebaseFields) {
    await update(completeOrderRef(waiterUid, orderId), localRec.firebaseFields);
    await deleteRecoveryRecord(recoveryKey);
    return {
      found: true,
      source: "local",
      status: localRec.firebaseFields.fiskalizacijaStatus,
      fiscalFields: localRec.firebaseFields,
    };
  }

  // If invoiceId is already known on Firebase or locally, check by ID directly.
  const existingId = Number(order?.fiskalInvoiceId || localRec?.invoiceId || 0);
  if (existingId > 0) {
    const res = await checkPendingInvoiceStatus({
      waiterUid,
      order: { ...order, fiskalInvoiceId: existingId },
    });
    return { found: true, source: "by_id", ...res };
  }

  const cfg = await ensureConfig();
  const clientRef = String(order?.fiskalClientRef || localRec?.clientRef || buildClientRef(orderId)).trim();
  const expectedTotal = round2(order?.fiskalExpectedTotal ?? localRec?.expectedTotal ?? order?.totalPrice);
  const expectedOp = String(order?.fiskalExpectedOperatorUuid || localRec?.expectedOperatorUuid || "").trim();
  const minIssuedMs = Number(order?.fiskalClaimAt || localRec?.startedAt || 0);

  // 2. Check GET /api/invoices/last first
  try {
    const lastWrapper = await requestJson(cfg, "/invoices/last");
    const lastReq = lastWrapper?.invoiceRequest || {};
    const lastResp = extractInvoiceResponse(lastWrapper);
    const lastNote = String(lastReq?.note || "");
    if (matchesClientRef(lastNote, clientRef) && Number(lastResp?.invoiceId || 0) > 0) {
      const mapped = mapVgInvoiceResponse(lastResp);
      const fiscalFields = buildFirebaseFiscalFields(mapped, {
        paymentType: localRec?.paymentType || order?.fiskalPaymentType,
        clientRef,
      });
      await saveRecoveryRecord({
        key: recoveryKey,
        kind: "issue",
        phase: "RESPONSE_UNSYNCED",
        waiterUid,
        orderId,
        invoiceId: mapped.invoiceId,
        firebaseFields: fiscalFields,
      });
      await update(completeOrderRef(waiterUid, orderId), fiscalFields);
      await deleteRecoveryRecord(recoveryKey);
      return { found: true, source: "last", status: mapped.status, fiscalFields, mapped };
    }
  } catch {
    // Continue to search endpoint
  }

  // 3. Search VG invoices in time window (fallback to 2 days window if claimAt missing)
  const fromMs = minIssuedMs > 0 ? minIssuedMs - 10 * 60 * 1000 : Date.now() - 48 * 60 * 60 * 1000;
  const searchBody = {
    fromDate: new Date(fromMs).toISOString(),
    toDate: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
    invoiceTypes: ["Invoice"],
  };
  if (expectedTotal > 0) {
    searchBody.amountFrom = round2(expectedTotal - 0.02);
    searchBody.amountTo = round2(expectedTotal + 0.02);
  }
  if (expectedOp) {
    searchBody.issuedBy = expectedOp;
  }

  const hits = await searchInvoices(searchBody);
  const exactHit = hits.find((h) =>
    matchInvoiceCandidate(h, { clientRef, expectedTotal, expectedOperatorUuid: expectedOp, minIssuedMs }).exact
  );

  if (exactHit && Number(exactHit.id || 0) > 0) {
    const mapped = mapVgInvoiceResponse(exactHit);
    const fiscalFields = buildFirebaseFiscalFields(mapped, {
      paymentType: localRec?.paymentType || order?.fiskalPaymentType,
      clientRef,
    });
    await saveRecoveryRecord({
      key: recoveryKey,
      kind: "issue",
      phase: "RESPONSE_UNSYNCED",
      waiterUid,
      orderId,
      invoiceId: mapped.invoiceId,
      firebaseFields: fiscalFields,
    });
    await update(completeOrderRef(waiterUid, orderId), fiscalFields);
    await deleteRecoveryRecord(recoveryKey);
    return { found: true, source: "search_exact", status: mapped.status, fiscalFields, mapped };
  }

  const probableHits = hits.filter((h) =>
    matchInvoiceCandidate(h, { clientRef, expectedTotal, expectedOperatorUuid: expectedOp, minIssuedMs }).probable
  );

  return {
    found: false,
    probableHits,
    message: probableHits.length
      ? `Pronađeno je ${probableHits.length} sličnih računa na VG servisu — provjerite prije ponovnog izdavanja.`
      : "Na VG eFiskal servisu nije pronađen izdat račun sa ovom referencom. Provjerite u VG portalu ili ponovite izdavanje samo ako ste sigurni da nije izdat.",
  };
};

/**
 * Checks status of a pending corrective invoice by fiskalCorrectiveInvoiceId
 * (GET /api/invoices/{correctiveInvoiceId}). NEVER issues a new invoice or storno.
 */
export const checkPendingCorrectiveStatus = async ({ waiterUid, order }) => {
  const orderId = String(order?.id || order?.orderId || "");
  const correctiveInvoiceId = Number(order?.fiskalCorrectiveInvoiceId || 0);
  if (!waiterUid || !orderId || correctiveInvoiceId <= 0) {
    throw new Error("Račun nema sačuvan VG korektivni invoiceId za provjeru statusa.");
  }

  const recoveryKey = makeRecoveryKey("storno", waiterUid, orderId);
  const cfg = await ensureConfig();
  const wrapper = await requestJson(cfg, `/invoices/${correctiveInvoiceId}`);
  const invResp = extractInvoiceResponse(wrapper);
  const mapped = mapVgCorrectiveResponse(invResp);
  const correctiveFields = buildFirebaseCorrectiveFields(mapped, {
    method: order?.fiskalCorrectiveMethod || "delete",
  });

  await saveRecoveryRecord({
    key: recoveryKey,
    kind: "storno",
    phase: "RESPONSE_UNSYNCED",
    waiterUid,
    orderId,
    invoiceId: mapped.invoiceId,
    firebaseFields: correctiveFields,
  });

  await update(completeOrderRef(waiterUid, orderId), correctiveFields);
  await deleteRecoveryRecord(recoveryKey);

  return { stornoStatus: mapped.stornoStatus, correctiveFields, mapped };
};

/**
 * Checks all pending regular AND corrective invoices (by existing VG invoiceId)
 * and syncs any unsynced local recovery records. NEVER issues a new invoice.
 */
export const checkAllPendingInvoices = async (entries = []) => {
  const results = { flushed: 0, checked: 0, completed: 0, stillPending: 0, errors: 0 };
  results.flushed = await flushUnsyncedLocalRecords();

  for (const { waiterUid, order } of entries) {
    const orderId = String(order?.id || order?.orderId || "");
    if (!waiterUid || !orderId) continue;

    const st = resolveFiscalStatus(order);
    const invoiceId = Number(order?.fiskalInvoiceId || 0);
    if (!order?.obrisano && st === FISCAL_STATUS.PENDING && invoiceId > 0) {
      results.checked += 1;
      try {
        const res = await checkPendingInvoiceStatus({ waiterUid, order });
        if (res.status === FISCAL_STATUS.COMPLETED) results.completed += 1;
        else if (res.status === FISCAL_STATUS.PENDING) results.stillPending += 1;
        else results.errors += 1;
      } catch {
        results.errors += 1;
      }
    }

    const sst = resolveFiscalStornoStatus(order);
    const correctiveId = Number(order?.fiskalCorrectiveInvoiceId || 0);
    if (sst === FISCAL_STORNO_STATUS.PENDING && correctiveId > 0) {
      results.checked += 1;
      try {
        const res = await checkPendingCorrectiveStatus({ waiterUid, order });
        if (res.stornoStatus === FISCAL_STORNO_STATUS.COMPLETED) results.completed += 1;
        else if (res.stornoStatus === FISCAL_STORNO_STATUS.PENDING) results.stillPending += 1;
        else results.errors += 1;
      } catch {
        results.errors += 1;
      }
    }
  }
  return results;
};

const acquireFiscalClaim = async (orderRef, { clientRef, paymentType, expectedTotal, expectedOperatorUuid, allowRetryAfterReconcile }) => {
  const nowMs = Date.now();
  let blockedReason = "";

  const tx = await runTransaction(
    orderRef,
    (current) => {
      if (!current || typeof current !== "object") {
        blockedReason = "Račun nije pronađen u bazi.";
        return undefined;
      }
      if (current.obrisano === true) {
        blockedReason = "Storniran račun se ne može fiskalizovati.";
        return undefined;
      }
      const status = resolveFiscalStatus(current, nowMs);
      if (status === FISCAL_STATUS.COMPLETED) {
        blockedReason = "Ovaj račun je već fiskalizovan.";
        return undefined;
      }
      if (status === FISCAL_STATUS.PENDING || Number(current.fiskalInvoiceId || 0) > 0) {
        blockedReason = "Račun je već poslat VG servisu i čeka JIKR. Koristite „Provjeri status” umjesto ponovnog izdavanja.";
        return undefined;
      }
      if (status === FISCAL_STATUS.IN_PROGRESS) {
        const claimAt = Number(current.fiskalClaimAt || 0);
        if (claimAt > 0 && nowMs - claimAt <= CLAIM_STALE_MS) {
          blockedReason = "Fiskalizacija ovog računa je već u toku na drugom uređaju/prozoru.";
          return undefined;
        }
        // Expired lock must NOT blindly re-issue unless caller explicitly reconciled!
        if (!allowRetryAfterReconcile) {
          blockedReason = "Prethodni pokušaj fiskalizacije nije završen (nepoznat ishod). Prvo kliknite „Provjeri s VG” da se spriječi dupli račun.";
          return undefined;
        }
      }
      if (status === FISCAL_STATUS.UNKNOWN && !allowRetryAfterReconcile) {
        blockedReason = "Prethodni pokušaj ima nepoznat ishod. Prvo kliknite „Provjeri s VG” da se spriječi dupli račun.";
        return undefined;
      }

      return {
        ...current,
        fiskalizovan: false,
        fiskalizacijaStatus: FISCAL_STATUS.IN_PROGRESS,
        fiskalClaimOwner: DEVICE_OWNER_ID,
        fiskalClaimAt: nowMs,
        fiskalClientRef: clientRef,
        fiskalPaymentType: paymentType,
        fiskalExpectedTotal: expectedTotal,
        fiskalExpectedOperatorUuid: expectedOperatorUuid,
        fiskalLastError: "",
      };
    },
    { applyLocally: false }
  );

  if (!tx.committed) {
    throw new Error(blockedReason || "Nije moguće zaključati račun za fiskalizaciju.");
  }
  return nowMs;
};

/**
 * Explicitly clears UNKNOWN status back to NONE only when the user manually confirms
 * after checking VG that no invoice was issued.
 */
export const resetUnknownAfterManualCheck = async ({ waiterUid, orderId }) => {
  const recoveryKey = makeRecoveryKey("issue", waiterUid, orderId);
  const localRec = await getRecoveryRecord(recoveryKey);
  if (localRec?.phase === "RESPONSE_UNSYNCED") {
    throw new Error("Postoji lokalno sačuvan odgovor VG servisa — prvo sinhronizujte njega!");
  }
  await update(completeOrderRef(waiterUid, orderId), {
    fiskalizacijaStatus: FISCAL_STATUS.NONE,
    fiskalClaimOwner: null,
    fiskalClaimAt: null,
    fiskalLastError: "",
  });
  await deleteRecoveryRecord(recoveryKey);
};

export const fiskalizujRacun = async ({
  waiterUid,
  order,
  paymentType,
  allowRetryAfterReconcile = false,
}) => {
  const orderId = String(order?.id || order?.orderId || "");
  if (!orderId || !waiterUid) {
    throw new Error("Račun nije validan.");
  }
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    throw new Error(
      "Nema internet konekcije. Račun se ne može poslati VG eFiskal servisu dok se veza ne vrati."
    );
  }

  // First flush any unsynced response for THIS receipt so we never re-issue!
  const recoveryKey = makeRecoveryKey("issue", waiterUid, orderId);
  const existingRec = await getRecoveryRecord(recoveryKey);
  if (existingRec?.phase === "RESPONSE_UNSYNCED" && existingRec.firebaseFields) {
    await update(completeOrderRef(waiterUid, orderId), existingRec.firebaseFields);
    await deleteRecoveryRecord(recoveryKey);
    return {
      initialDepositRequired: false,
      fiscalFields: existingRec.firebaseFields,
      status: existingRec.firebaseFields.fiskalizacijaStatus,
      pdfUrl: "",
      recoveredFromLocal: true,
    };
  }

  const currentStatus = resolveFiscalStatus(order);
  if (order?.obrisano === true) {
    throw new Error("Storniran račun se ne može fiskalizovati.");
  }
  if (currentStatus === FISCAL_STATUS.COMPLETED) {
    throw new Error("Ovaj račun je već fiskalizovan.");
  }
  if (currentStatus === FISCAL_STATUS.PENDING || Number(order?.fiskalInvoiceId || 0) > 0) {
    throw new Error("Račun već ima VG invoiceId i čeka JIKR. Koristite „Provjeri status”.");
  }
  if (currentStatus === FISCAL_STATUS.UNKNOWN && !allowRetryAfterReconcile) {
    throw new Error("Ishod prethodnog slanja je nepoznat. Prvo kliknite „Provjeri s VG”.");
  }

  // Pre-send validation (NO claim held yet, NO risk of duplicate invoice)
  const cfg = await ensureConfig();
  const items = await resolveAndValidateItems(order);
  const operatorUuid = await resolveOperatorUuid(cfg, waiterUid);

  const statusResp = await requestJson(cfg, "/status");
  if (!statusResp?.isConfigured) {
    throw new Error("VG eFiskal uređaj nije konfigurisan na serveru.");
  }
  if (statusResp?.requireInitialDeposit) {
    return { initialDepositRequired: true, operatorUuid };
  }

  const jsonItems = [];
  let calculatedTotal = 0;

  for (const item of items) {
    const articleUuid = await ensureArticleUuid(cfg, item);
    const qty = Math.max(1, item.quantity);
    const unitPrice = round2(item.unitPrice);
    const lineTotal = round2(unitPrice * qty);
    calculatedTotal = round2(calculatedTotal + lineTotal);

    jsonItems.push({
      articleUuid,
      name: item.name,
      uom: item.uom,
      label: item.taxLabel,
      taxRate: Number.isFinite(item.taxRate)
        ? item.taxRate
        : taxRateForLabel(item.taxLabel),
      unitPrice,
      quantity: qty,
      discount: 0,
      discountAmount: 0.0,
      totalAmount: lineTotal,
    });
  }

  const safePayType = String(paymentType).toLowerCase() === "card" ? "Card" : "BankNote";
  const clientRef = buildClientRef(orderId);
  const orderRef = completeOrderRef(waiterUid, orderId);

  // Atomically claim the receipt in Firebase BEFORE calling POST /invoices
  const claimAt = await acquireFiscalClaim(orderRef, {
    clientRef,
    paymentType: safePayType,
    expectedTotal: calculatedTotal,
    expectedOperatorUuid: operatorUuid,
    allowRetryAfterReconcile,
  });

  // Save in-flight record locally BEFORE calling POST /invoices
  await saveRecoveryRecord({
    key: recoveryKey,
    kind: "issue",
    phase: "SENDING",
    waiterUid,
    orderId,
    clientRef,
    paymentType: safePayType,
    expectedTotal: calculatedTotal,
    expectedOperatorUuid: operatorUuid,
    startedAt: claimAt,
  });

  let resp;
  try {
    resp = await requestJson(cfg, "/invoices", {
      method: "POST",
      timeoutMs: WRITE_TIMEOUT_MS,
      body: {
        print: false,
        receiptLayout: "Slip",
        receiptImageFormat: "Pdf",
        renderReceiptImage: true,
        invoiceRequest: {
          issuedBy: operatorUuid,
          invoiceType: "Invoice",
          invoiceKind: "Cash",
          payment: [{ amount: calculatedTotal, paymentType: safePayType }],
          items: jsonItems,
          note: clientRef,
        },
      },
    });
  } catch (err) {
    if (isDefinitiveClientRejection(err)) {
      // VG explicitly rejected with 4xx (not 408/429) — safe to release claim as ERROR/retryable.
      try {
        await update(orderRef, {
          fiskalizovan: false,
          fiskalizacijaStatus: FISCAL_STATUS.ERROR,
          fiskalLastError: err.message,
          fiskalLastCheckAt: Date.now(),
          fiskalClaimOwner: null,
          fiskalClaimAt: null,
        });
      } catch { /* ignore */ }
      await deleteRecoveryRecord(recoveryKey);
      throw err;
    }

    // Timeout, network drop, or 5xx: outcome is UNKNOWN! Never auto-re-issue!
    if (isUncertainOutcomeError(err)) {
      try {
        await update(orderRef, {
          fiskalizovan: false,
          fiskalizacijaStatus: FISCAL_STATUS.UNKNOWN,
          fiskalLastError: `${err.message} — NE slati ponovo prije provjere na VG servisu!`,
          fiskalLastCheckAt: Date.now(),
          fiskalClaimOwner: null,
          fiskalClaimAt: claimAt,
        });
      } catch { /* ignore; local SENDING record + stale claim protect against double issue */ }
      throw new Error(
        `${err.message}\n\nIshod je NEPOZNAT — račun je zaključan kako ne bi došlo do duplog izdavanja. Kliknite „Provjeri s VG” da provjerite da li je račun već izdat.`,
        { cause: err }
      );
    }
    throw err;
  }

  const mapped = mapVgInvoiceResponse(resp);
  const fiscalFields = buildFirebaseFiscalFields(mapped, {
    paymentType: safePayType,
    clientRef,
  });

  // 1. Persist VG response locally FIRST so Firebase write failure NEVER loses invoiceId!
  await saveRecoveryRecord({
    key: recoveryKey,
    kind: "issue",
    phase: "RESPONSE_UNSYNCED",
    waiterUid,
    orderId,
    invoiceId: mapped.invoiceId,
    clientRef,
    paymentType: safePayType,
    firebaseFields: fiscalFields,
  });

  // 2. Persist to Firebase
  try {
    await update(orderRef, fiscalFields);
    await deleteRecoveryRecord(recoveryKey);
  } catch (fbErr) {
    return {
      initialDepositRequired: false,
      fiscalFields,
      status: mapped.status,
      efiQueueSize: Number(statusResp?.efiQueueSize || 0),
      pdfUrl: safePdfUrl(resp),
      firebaseSyncFailed: true,
      firebaseSyncError: fbErr?.message || "Upis u bazu nije uspio, ali je VG invoiceId sačuvan lokalno.",
    };
  }

  return {
    initialDepositRequired: false,
    fiscalFields,
    status: mapped.status,
    efiQueueSize: Number(statusResp?.efiQueueSize || 0),
    pdfUrl: safePdfUrl(resp),
    firebaseSyncFailed: false,
  };
};

// ─────────────────────────────────────────────────────────────────────────────
// Fiscal Storno / Corrective Invoice (DELETE /api/invoices/{id} + fallback)
// ─────────────────────────────────────────────────────────────────────────────

const acquireStornoClaim = async (orderRef, { allowRetryAfterReconcile }) => {
  const nowMs = Date.now();
  let blockedReason = "";

  const tx = await runTransaction(
    orderRef,
    (current) => {
      if (!current || typeof current !== "object") {
        blockedReason = "Račun nije pronađen u bazi.";
        return undefined;
      }
      if (current.obrisano === true) {
        blockedReason = "Ovaj račun je već storniran.";
        return undefined;
      }
      const st = resolveFiscalStornoStatus(current, nowMs);
      if (st === FISCAL_STORNO_STATUS.COMPLETED || st === FISCAL_STORNO_STATUS.PENDING) {
        blockedReason = "Korektivni račun je već izdat na VG servisu.";
        return undefined;
      }
      if (st === FISCAL_STORNO_STATUS.IN_PROGRESS) {
        const claimAt = Number(current.fiskalStornoClaimAt || 0);
        if (claimAt > 0 && nowMs - claimAt <= CLAIM_STALE_MS) {
          blockedReason = "Fiskalni storno ovog računa je već u toku na drugom uređaju.";
          return undefined;
        }
        if (!allowRetryAfterReconcile) {
          blockedReason = "Prethodni fiskalni storno ima nepoznat ishod. Prvo provjerite status na VG servisu.";
          return undefined;
        }
      }
      if (st === FISCAL_STORNO_STATUS.UNKNOWN && !allowRetryAfterReconcile) {
        blockedReason = "Prethodni fiskalni storno ima nepoznat ishod. Prvo provjerite status na VG servisu.";
        return undefined;
      }
      return {
        ...current,
        fiskalStornoStatus: FISCAL_STORNO_STATUS.IN_PROGRESS,
        fiskalStornoClaimOwner: DEVICE_OWNER_ID,
        fiskalStornoClaimAt: nowMs,
        fiskalCorrectiveError: "",
      };
    },
    { applyLocally: false }
  );

  if (!tx.committed) {
    throw new Error(blockedReason || "Nije moguće zaključati račun za fiskalni storno.");
  }
  return nowMs;
};

const checkOriginalIsCanceledOnVg = async (cfg, order) => {
  const invoiceId = Number(order?.fiskalInvoiceId || 0);
  const iic = String(order?.fiskalIic || "").trim();
  const filter = iic ? { iic } : {};
  if (!iic && order?.fiskalIssuedAt) {
    const ms = Date.parse(order.fiskalIssuedAt);
    if (Number.isFinite(ms)) {
      filter.fromDate = new Date(ms - 10 * 60 * 1000).toISOString();
      filter.toDate = new Date(ms + 10 * 60 * 1000).toISOString();
    }
  }
  if (!Object.keys(filter).length) return null;
  try {
    const list = await requestJson(cfg, "/invoices/search", { method: "POST", body: filter });
    if (!Array.isArray(list)) return null;
    return list.find((item) => Number(item?.id || 0) === invoiceId || (iic && item?.iic === iic)) || null;
  } catch {
    return null;
  }
};

export const reconcileUnknownStorno = async ({ waiterUid, order }) => {
  const orderId = String(order?.id || order?.orderId || "");
  if (!waiterUid || !orderId) throw new Error("Račun nije validan.");

  const recoveryKey = makeRecoveryKey("storno", waiterUid, orderId);
  const localRec = await getRecoveryRecord(recoveryKey);
  if (localRec?.phase === "RESPONSE_UNSYNCED" && localRec.firebaseFields) {
    await update(completeOrderRef(waiterUid, orderId), localRec.firebaseFields);
    await deleteRecoveryRecord(recoveryKey);
    return { canceled: true, source: "local", correctiveFields: localRec.firebaseFields };
  }

  const cfg = await ensureConfig();
  const original = await checkOriginalIsCanceledOnVg(cfg, order);
  if (original?.isCanceled === true) {
    const fields = {
      fiskalStorniran: true,
      fiskalStornoStatus: FISCAL_STORNO_STATUS.COMPLETED,
      fiskalCorrectiveMethod: "reconciled",
      fiskalStornoLastCheckAt: Date.now(),
      fiskalCorrectiveError: "",
      fiskalStornoClaimOwner: null,
      fiskalStornoClaimAt: null,
    };
    await saveRecoveryRecord({
      key: recoveryKey,
      kind: "storno",
      phase: "RESPONSE_UNSYNCED",
      waiterUid,
      orderId,
      firebaseFields: fields,
    });
    await update(completeOrderRef(waiterUid, orderId), fields);
    await deleteRecoveryRecord(recoveryKey);
    return { canceled: true, source: "vg_search", correctiveFields: fields };
  }

  return {
    canceled: false,
    message: "Na VG servisu originalni račun još nije označen kao storniran (isCanceled=false). Provjerite ručno na VG portalu prije ponovnog pokušaja.",
  };
};

/**
 * Issues a corrective fiscal invoice (full refund) on VG eFiskal BEFORE Firebase storno commit.
 * If VG fails or outcome is unknown, throws so Firebase is NOT marked obrisano=true.
 */
export const executeFiscalStorno = async ({ waiterUid, order, allowRetryAfterReconcile = false }) => {
  const orderId = String(order?.id || order?.orderId || "");
  if (!waiterUid || !orderId) throw new Error("Račun nije validan.");

  const fStatus = resolveFiscalStatus(order);
  const invoiceId = Number(order?.fiskalInvoiceId || 0);

  if (fStatus === FISCAL_STATUS.IN_PROGRESS || fStatus === FISCAL_STATUS.UNKNOWN) {
    throw new Error(
      "Ne možete stornirati račun dok je fiskalizacija u toku ili nepoznatog ishoda. Prvo provjerite status na VG servisu."
    );
  }

  // Non-fiscalized receipt — no VG call needed.
  if (fStatus !== FISCAL_STATUS.COMPLETED && fStatus !== FISCAL_STATUS.PENDING && invoiceId <= 0) {
    return { needed: false, correctiveFields: null };
  }

  // If corrective was already issued previously (e.g. VG succeeded, Firebase storno failed), do NOT re-issue!
  const existingStornoStatus = resolveFiscalStornoStatus(order);
  if (existingStornoStatus === FISCAL_STORNO_STATUS.COMPLETED || existingStornoStatus === FISCAL_STORNO_STATUS.PENDING) {
    return { needed: true, alreadyIssued: true, correctiveFields: null };
  }

  const recoveryKey = makeRecoveryKey("storno", waiterUid, orderId);
  const localRec = await getRecoveryRecord(recoveryKey);
  if (localRec?.phase === "RESPONSE_UNSYNCED" && localRec.firebaseFields) {
    await update(completeOrderRef(waiterUid, orderId), localRec.firebaseFields);
    await deleteRecoveryRecord(recoveryKey);
    return { needed: true, alreadyIssued: true, correctiveFields: localRec.firebaseFields };
  }

  if (fStatus === FISCAL_STATUS.PENDING) {
    // Check VG first to see if it already became Completed before attempting refund
    const refreshed = await checkPendingInvoiceStatus({ waiterUid, order });
    if (refreshed.status === FISCAL_STATUS.PENDING) {
      throw new Error(
        "Račun još čeka JIKR od Poreske uprave (Pending). Sačekajte da se fiskalizacija završi prije fiskalnog storna."
      );
    }
    if (refreshed.status === FISCAL_STATUS.ERROR) {
      throw new Error(
        "Originalni račun ima grešku na VG servisu. Provjerite ga u VG portalu prije storniranja."
      );
    }
    order = { ...order, ...refreshed.fiscalFields };
  }

  const cfg = await ensureConfig();
  const orderRef = completeOrderRef(waiterUid, orderId);

  // Check VG first whether original is ALREADY canceled (prevents double refund!)
  const existingOnVg = await checkOriginalIsCanceledOnVg(cfg, order);
  if (existingOnVg?.isCanceled === true) {
    const fields = {
      fiskalStorniran: true,
      fiskalStornoStatus: FISCAL_STORNO_STATUS.COMPLETED,
      fiskalCorrectiveMethod: "reconciled",
      fiskalStornoLastCheckAt: Date.now(),
      fiskalCorrectiveError: "",
      fiskalStornoClaimOwner: null,
      fiskalStornoClaimAt: null,
    };
    await update(orderRef, fields);
    return { needed: true, alreadyIssued: true, correctiveFields: fields };
  }

  const claimAt = await acquireStornoClaim(orderRef, { allowRetryAfterReconcile });
  await saveRecoveryRecord({
    key: recoveryKey,
    kind: "storno",
    phase: "SENDING",
    waiterUid,
    orderId,
    originalInvoiceId: invoiceId,
    startedAt: claimAt,
  });

  let resp = null;
  let method = "delete";

  try {
    resp = await requestJson(cfg, `/invoices/${invoiceId}`, {
      method: "DELETE",
      timeoutMs: WRITE_TIMEOUT_MS,
      body: {
        print: false,
        receiptLayout: "Slip",
        receiptImageFormat: "Pdf",
        renderReceiptImage: true,
      },
    });
  } catch (deleteErr) {
    let finalErr = deleteErr;
    // Only fall back to general corrective invoice if DELETE explicitly returned 404 (not on this device)
    // AND we have original IIC + issuedAt.
    const canFallbackCorrective =
      deleteErr instanceof FiskalHttpError &&
      deleteErr.status === 404 &&
      String(order?.fiskalIic || "").trim().length > 0 &&
      String(order?.fiskalIssuedAt || "").trim().length > 0;

    if (canFallbackCorrective) {
      let corrItems;
      let operatorUuid;
      try {
        corrItems = await resolveAndValidateItems(order);
        operatorUuid = await resolveOperatorUuid(cfg, waiterUid);
      } catch (preErr) {
        try {
          await update(orderRef, {
            fiskalStornoStatus: FISCAL_STORNO_STATUS.ERROR,
            fiskalCorrectiveError: preErr?.message || "Validacija artikala za korektivni račun nije uspjela.",
            fiskalStornoLastCheckAt: Date.now(),
            fiskalStornoClaimOwner: null,
            fiskalStornoClaimAt: null,
          });
        } catch { /* ignore */ }
        await deleteRecoveryRecord(recoveryKey);
        throw preErr;
      }

      method = "corrective";
      const jsonItems = [];
      let calcTotal = 0;
      for (const item of corrItems) {
        const articleUuid = await ensureArticleUuid(cfg, item);
        const qty = -Math.max(1, item.quantity);
        const unitPrice = round2(item.unitPrice);
        const lineTotal = round2(unitPrice * qty);
        calcTotal = round2(calcTotal + lineTotal);
        jsonItems.push({
          articleUuid,
          name: item.name,
          uom: item.uom,
          label: item.taxLabel,
          taxRate: Number.isFinite(item.taxRate) ? item.taxRate : taxRateForLabel(item.taxLabel),
          unitPrice,
          quantity: qty,
          discount: 0,
          discountAmount: 0.0,
          totalAmount: lineTotal,
        });
      }
      const payType = String(order?.fiskalPaymentType || "BankNote");
      try {
        resp = await requestJson(cfg, "/invoices", {
          method: "POST",
          timeoutMs: WRITE_TIMEOUT_MS,
          body: {
            print: false,
            receiptLayout: "Slip",
            receiptImageFormat: "Pdf",
            renderReceiptImage: true,
            invoiceRequest: {
              issuedBy: operatorUuid,
              invoiceType: "Corrective",
              invoiceKind: "Cash",
              correctiveInvoice: {
                iicReference: String(order.fiskalIic).trim(),
                issueDateTime: String(order.fiskalIssuedAt).trim(),
                correctiveInvoiceType: "Corrective",
              },
              payment: [{ amount: calcTotal, paymentType: payType }],
              items: jsonItems,
              note: `STORNO:${orderId}`,
            },
          },
        });
      } catch (corrErr) {
        finalErr = corrErr;
      }
    }

    if (!resp) {
      if (isDefinitiveClientRejection(finalErr)) {
        try {
          await update(orderRef, {
            fiskalStornoStatus: FISCAL_STORNO_STATUS.ERROR,
            fiskalCorrectiveError: finalErr.message,
            fiskalStornoLastCheckAt: Date.now(),
            fiskalStornoClaimOwner: null,
            fiskalStornoClaimAt: null,
          });
        } catch { /* ignore */ }
        await deleteRecoveryRecord(recoveryKey);
        throw finalErr;
      }
      // Uncertain outcome — do NOT mark obrisano=true and do NOT retry blindly!
      try {
        await update(orderRef, {
          fiskalStornoStatus: FISCAL_STORNO_STATUS.UNKNOWN,
          fiskalCorrectiveError: `${finalErr.message} — NE ponavljajte storno prije provjere na VG servisu!`,
          fiskalStornoLastCheckAt: Date.now(),
          fiskalStornoClaimOwner: null,
          fiskalStornoClaimAt: claimAt,
        });
      } catch { /* ignore */ }
      throw new Error(
        `${finalErr.message}\n\nIshod fiskalnog storna je NEPOZNAT — račun u bazi NIJE storniran. Prvo kliknite „Provjeri storno s VG”.`,
        { cause: deleteErr }
      );
    }
  }

  const mapped = mapVgCorrectiveResponse(resp);
  const correctiveFields = buildFirebaseCorrectiveFields(mapped, { method });

  // Persist locally FIRST before Firebase update!
  await saveRecoveryRecord({
    key: recoveryKey,
    kind: "storno",
    phase: "RESPONSE_UNSYNCED",
    waiterUid,
    orderId,
    correctiveInvoiceId: mapped.invoiceId,
    firebaseFields: correctiveFields,
  });

  if (!mapped.isStornoIssued) {
    try {
      await update(orderRef, correctiveFields);
      await deleteRecoveryRecord(recoveryKey);
    } catch { /* keep locally */ }
    throw new Error(
      correctiveFields.fiskalCorrectiveError || "VG eFiskal nije prihvatio korektivni račun."
    );
  }

  try {
    await update(orderRef, correctiveFields);
    await deleteRecoveryRecord(recoveryKey);
  } catch {
    // Keep RESPONSE_UNSYNCED locally so we NEVER re-issue DELETE /invoices/{id}!
  }

  return {
    needed: true,
    alreadyIssued: false,
    correctiveFields,
    stornoStatus: mapped.stornoStatus,
    pdfUrl: safePdfUrl(resp),
  };
};
