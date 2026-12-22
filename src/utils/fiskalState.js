// Pure fiscalization state machine & VG eFiskal response mapping helpers.
// Shared logic mirrored verbatim on Android (FiskalState.java).

export const FISCAL_STATUS = {
  NONE: "nijefiskalizovan",
  IN_PROGRESS: "u_toku",
  UNKNOWN: "nepoznat_ishod",
  PENDING: "ceka_fiskalizaciju",
  COMPLETED: "fiskalizovan",
  ERROR: "greska",
};

export const FISCAL_STORNO_STATUS = {
  NONE: "",
  IN_PROGRESS: "u_toku",
  UNKNOWN: "nepoznat_ishod",
  PENDING: "ceka_fiskalizaciju",
  COMPLETED: "storniran",
  ERROR: "greska",
};

// How long an in-flight claim may sit without completion before it becomes UNKNOWN.
// IMPORTANT: An expired claim NEVER allows automatic re-issuance — it forces reconciliation!
export const CLAIM_STALE_MS = 90 * 1000;

export const CLIENT_REF_PREFIX = "MV:";

export const buildClientRef = (orderId) => {
  const clean = String(orderId || "").trim();
  return clean ? `${CLIENT_REF_PREFIX}${clean}` : "";
};

/**
 * Matches a client reference token strictly so e.g. "MV:12" NEVER matches "MV:123".
 * Accepts exact note equality or exact whitespace/separator-delimited token match.
 */
export const matchesClientRef = (note, clientRef) => {
  const cleanNote = String(note || "").trim();
  const cleanRef = String(clientRef || "").trim();
  if (!cleanNote || !cleanRef) return false;
  if (cleanNote === cleanRef) return true;
  const tokens = cleanNote.split(/[\s;,|]+/);
  return tokens.includes(cleanRef);
};

export const hasNonEmpty = (val) => String(val ?? "").trim().length > 0;

export const toEpochMs = (value) => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
};

export const resolveFiscalStatus = (order, nowMs = Date.now()) => {
  if (!order || typeof order !== "object") return FISCAL_STATUS.NONE;

  const rawStatus = String(order.fiskalizacijaStatus || "").trim().toLowerCase();
  const fic = String(order.fiskalFic || "").trim();
  const invoiceId = Number(order.fiskalInvoiceId || 0);
  const claimAt = toEpochMs(order.fiskalClaimAt);

  if (rawStatus === FISCAL_STATUS.COMPLETED) {
    // Never trust COMPLETED without an actual JIKR (registrationFic).
    return fic ? FISCAL_STATUS.COMPLETED : FISCAL_STATUS.PENDING;
  }
  if (rawStatus === FISCAL_STATUS.PENDING) {
    return FISCAL_STATUS.PENDING;
  }
  if (rawStatus === FISCAL_STATUS.ERROR) {
    return FISCAL_STATUS.ERROR;
  }
  if (rawStatus === FISCAL_STATUS.UNKNOWN) {
    return FISCAL_STATUS.UNKNOWN;
  }
  if (rawStatus === FISCAL_STATUS.IN_PROGRESS) {
    if (claimAt > 0 && nowMs - claimAt > CLAIM_STALE_MS) {
      return FISCAL_STATUS.UNKNOWN;
    }
    return FISCAL_STATUS.IN_PROGRESS;
  }

  // Backward compatibility for legacy receipts saved before fiskalizacijaStatus existed.
  if (order.fiskalizovan === true) {
    return fic ? FISCAL_STATUS.COMPLETED : FISCAL_STATUS.PENDING;
  }
  if (invoiceId > 0) {
    return FISCAL_STATUS.PENDING;
  }
  return FISCAL_STATUS.NONE;
};

export const resolveFiscalStornoStatus = (order, nowMs = Date.now()) => {
  if (!order || typeof order !== "object") return FISCAL_STORNO_STATUS.NONE;
  const raw = String(order.fiskalStornoStatus || "").trim().toLowerCase();
  const claimAt = toEpochMs(order.fiskalStornoClaimAt);

  if (raw === FISCAL_STORNO_STATUS.COMPLETED) return FISCAL_STORNO_STATUS.COMPLETED;
  if (raw === FISCAL_STORNO_STATUS.PENDING) return FISCAL_STORNO_STATUS.PENDING;
  if (raw === FISCAL_STORNO_STATUS.ERROR) return FISCAL_STORNO_STATUS.ERROR;
  if (raw === FISCAL_STORNO_STATUS.UNKNOWN) return FISCAL_STORNO_STATUS.UNKNOWN;
  if (raw === FISCAL_STORNO_STATUS.IN_PROGRESS) {
    if (claimAt > 0 && nowMs - claimAt > CLAIM_STALE_MS) {
      return FISCAL_STORNO_STATUS.UNKNOWN;
    }
    return FISCAL_STORNO_STATUS.IN_PROGRESS;
  }
  if (order.fiskalStorniran === true) return FISCAL_STORNO_STATUS.COMPLETED;
  return FISCAL_STORNO_STATUS.NONE;
};

export const isReceiptFiscalizedOrPending = (order, nowMs = Date.now()) => {
  const st = resolveFiscalStatus(order, nowMs);
  return (
    st === FISCAL_STATUS.COMPLETED ||
    st === FISCAL_STATUS.PENDING ||
    Number(order?.fiskalInvoiceId || 0) > 0
  );
};

export const needsAttention = (order, nowMs = Date.now()) => {
  const st = resolveFiscalStatus(order, nowMs);
  const sst = resolveFiscalStornoStatus(order, nowMs);
  return (
    st === FISCAL_STATUS.PENDING ||
    st === FISCAL_STATUS.ERROR ||
    st === FISCAL_STATUS.UNKNOWN ||
    st === FISCAL_STATUS.IN_PROGRESS ||
    sst === FISCAL_STORNO_STATUS.PENDING ||
    sst === FISCAL_STORNO_STATUS.ERROR ||
    sst === FISCAL_STORNO_STATUS.UNKNOWN ||
    sst === FISCAL_STORNO_STATUS.IN_PROGRESS
  );
};

/**
 * Maps a VG eFiskal invoiceResponse (from POST /invoices or GET /invoices/{id})
 * to normalized status + Firebase fields.
 *
 * Official docs (https://api.fiskalizacija.me/):
 *   registrationStatus: "Completed" | "Pending" | "Error" (prose also writes "ERROR")
 */
export const mapVgInvoiceResponse = (resp) => {
  const invoiceId = Number(resp?.invoiceId ?? resp?.id ?? 0) || 0;
  const uuid = String(resp?.uuid || "").trim();
  const invoiceNumber = String(resp?.invoiceNumber || "").trim();
  const iic = String(resp?.iic || "").trim();
  const fic = String(resp?.registrationFic || "").trim();
  const verificationUrl = String(resp?.verificationUrl || "").trim();
  const issuedAt = String(resp?.issuedAt || "").trim();
  const regStatusRaw = String(resp?.registrationStatus || "").trim();
  const regLower = regStatusRaw.toLowerCase();
  const regError = String(resp?.registrationError || "").trim();

  let status = FISCAL_STATUS.ERROR;
  let isCompleted = false;
  let isOfflinePending = false;

  if (regLower === "error") {
    status = FISCAL_STATUS.ERROR;
    isCompleted = false;
  } else if (regLower === "completed" && fic) {
    status = FISCAL_STATUS.COMPLETED;
    isCompleted = true;
  } else if (regLower === "pending" || (invoiceId > 0 && !fic)) {
    status = FISCAL_STATUS.PENDING;
    isCompleted = false;
    isOfflinePending = true;
  } else if (invoiceId > 0) {
    status = FISCAL_STATUS.PENDING;
    isCompleted = false;
    isOfflinePending = true;
  }

  return {
    status,
    isCompleted,
    isOfflinePending,
    invoiceId,
    uuid,
    invoiceNumber,
    iic,
    fic,
    verificationUrl,
    issuedAt,
    registrationStatus: regStatusRaw,
    registrationError: regError,
    isCanceled: resp?.isCanceled === true,
  };
};

export const mapVgCorrectiveResponse = (resp) => {
  const mapped = mapVgInvoiceResponse(resp);
  let stornoStatus = FISCAL_STORNO_STATUS.ERROR;
  if (mapped.status === FISCAL_STATUS.COMPLETED) {
    stornoStatus = FISCAL_STORNO_STATUS.COMPLETED;
  } else if (mapped.status === FISCAL_STATUS.PENDING) {
    stornoStatus = FISCAL_STORNO_STATUS.PENDING;
  }
  return {
    ...mapped,
    stornoStatus,
    isStornoIssued:
      stornoStatus === FISCAL_STORNO_STATUS.COMPLETED ||
      stornoStatus === FISCAL_STORNO_STATUS.PENDING,
  };
};

export const buildFirebaseFiscalFields = (mapped, { paymentType, clientRef, nowMs = Date.now() } = {}) => {
  const fields = {
    fiskalizovan: mapped.isCompleted,
    fiskalizacijaStatus: mapped.status,
    fiskalInvoiceId: mapped.invoiceId,
    fiskalUuid: mapped.uuid,
    fiskalInvoiceNumber: mapped.invoiceNumber,
    fiskalIic: mapped.iic,
    fiskalFic: mapped.fic,
    fiskalVerificationUrl: mapped.verificationUrl,
    fiskalIssuedAt: mapped.issuedAt,
    fiskalRegistrationStatus: mapped.registrationStatus,
    fiskalRegistrationError: mapped.registrationError,
    fiskalIsIssuedOffline: mapped.isOfflinePending,
    fiskalLastCheckAt: nowMs,
    fiskalLastError: mapped.status === FISCAL_STATUS.ERROR ? (mapped.registrationError || "VG eFiskal je vratio grešku.") : "",
    fiskalClaimOwner: null,
    fiskalClaimAt: null,
  };
  if (paymentType) fields.fiskalPaymentType = paymentType;
  if (clientRef) fields.fiskalClientRef = clientRef;
  return fields;
};

export const buildFirebaseCorrectiveFields = (mapped, { method = "delete", nowMs = Date.now() } = {}) => ({
  fiskalStorniran: mapped.isStornoIssued,
  fiskalStornoStatus: mapped.stornoStatus,
  fiskalCorrectiveInvoiceId: mapped.invoiceId,
  fiskalCorrectiveUuid: mapped.uuid,
  fiskalCorrectiveInvoiceNumber: mapped.invoiceNumber,
  fiskalCorrectiveIic: mapped.iic,
  fiskalCorrectiveFic: mapped.fic,
  fiskalCorrectiveRegistrationStatus: mapped.registrationStatus,
  fiskalCorrectiveError: mapped.stornoStatus === FISCAL_STORNO_STATUS.ERROR
    ? (mapped.registrationError || "VG eFiskal je vratio grešku za korektivni račun.")
    : "",
  fiskalCorrectiveIssuedAt: mapped.issuedAt,
  fiskalCorrectiveMethod: method,
  fiskalStornoLastCheckAt: nowMs,
  fiskalStornoClaimOwner: null,
  fiskalStornoClaimAt: null,
});

export const matchInvoiceCandidate = (candidate, { clientRef, expectedTotal, expectedOperatorUuid, minIssuedMs }) => {
  if (!candidate || typeof candidate !== "object") return { exact: false, probable: false };
  const note = String(candidate.note || "").trim();
  if (matchesClientRef(note, clientRef)) {
    return { exact: true, probable: true };
  }
  const candAmount = Number(candidate.totalAmount);
  const expAmount = Number(expectedTotal);
  const amountMatches =
    Number.isFinite(candAmount) &&
    Number.isFinite(expAmount) &&
    Math.abs(candAmount - expAmount) <= 0.01;
  const opMatches =
    !expectedOperatorUuid ||
    !candidate.issuedBy ||
    String(candidate.issuedBy).trim() === String(expectedOperatorUuid).trim();
  const issuedMs = candidate.issuedAt ? Date.parse(candidate.issuedAt) : 0;
  const timeMatches = !minIssuedMs || !issuedMs || issuedMs >= minIssuedMs - 2 * 60 * 1000;

  return { exact: false, probable: amountMatches && opMatches && timeMatches };
};

export const fiscalStatusMeta = (status) => {
  switch (status) {
    case FISCAL_STATUS.COMPLETED:
      return { label: "FISKALIZOVAN", bg: "#e3eee9", color: "#176B55", border: "#b9d8ca" };
    case FISCAL_STATUS.PENDING:
      return { label: "ČEKA FISKALIZACIJU (JIKR)", bg: "#FEF3C7", color: "#92400E", border: "#F59E0B" };
    case FISCAL_STATUS.IN_PROGRESS:
      return { label: "SLANJE U TOKU…", bg: "#E0F2FE", color: "#075985", border: "#7DD3FC" };
    case FISCAL_STATUS.UNKNOWN:
      return { label: "NEPOZNAT ISHOD — PROVJERI VG", bg: "#FEE2E2", color: "#991B1B", border: "#EF4444" };
    case FISCAL_STATUS.ERROR:
      return { label: "GREŠKA FISKALIZACIJE", bg: "#FEE2E2", color: "#B71C1C", border: "#FCA5A5" };
    default:
      return { label: "NIJE FISKALIZOVAN", bg: "#F1F5F9", color: "#475569", border: "#CBD5E1" };
  }
};

export const fiscalStornoMeta = (status) => {
  switch (status) {
    case FISCAL_STORNO_STATUS.COMPLETED:
      return { label: "FISKALNO STORNIRAN", bg: "#FEE2E2", color: "#991B1B", border: "#FCA5A5" };
    case FISCAL_STORNO_STATUS.PENDING:
      return { label: "KOREKTIVNI ČEKA JIKR", bg: "#FEF3C7", color: "#92400E", border: "#F59E0B" };
    case FISCAL_STORNO_STATUS.IN_PROGRESS:
      return { label: "FISKALNI STORNO U TOKU…", bg: "#E0F2FE", color: "#075985", border: "#7DD3FC" };
    case FISCAL_STORNO_STATUS.UNKNOWN:
      return { label: "NEPOZNAT ISHOD STORNA — PROVJERI VG", bg: "#FEE2E2", color: "#991B1B", border: "#EF4444" };
    case FISCAL_STORNO_STATUS.ERROR:
      return { label: "GREŠKA FISKALNOG STORNA", bg: "#FEE2E2", color: "#B71C1C", border: "#FCA5A5" };
    default:
      return null;
  }
};
