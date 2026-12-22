import test from "node:test";
import assert from "node:assert/strict";
import {
  CLAIM_STALE_MS,
  FISCAL_STATUS,
  FISCAL_STORNO_STATUS,
  buildClientRef,
  buildFirebaseCorrectiveFields,
  buildFirebaseFiscalFields,
  isReceiptFiscalizedOrPending,
  mapVgCorrectiveResponse,
  mapVgInvoiceResponse,
  matchInvoiceCandidate,
  matchesClientRef,
  resolveFiscalStatus,
  resolveFiscalStornoStatus,
} from "./fiskalState.js";

test("mapVgInvoiceResponse marks Completed only when JIKR (registrationFic) is present", () => {
  const ok = mapVgInvoiceResponse({
    invoiceId: 101,
    registrationStatus: "Completed",
    registrationFic: "FIC-123",
    iic: "IIC-123",
    invoiceNumber: "1-1-101/2026",
  });
  assert.equal(ok.status, FISCAL_STATUS.COMPLETED);
  assert.equal(ok.isCompleted, true);
  assert.equal(ok.isOfflinePending, false);

  // Completed without JIKR must downgrade to Pending (never fake fiscalized!)
  const missingFic = mapVgInvoiceResponse({
    invoiceId: 102,
    registrationStatus: "Completed",
    registrationFic: "",
    iic: "IIC-102",
  });
  assert.equal(missingFic.status, FISCAL_STATUS.PENDING);
  assert.equal(missingFic.isCompleted, false);
  assert.equal(missingFic.isOfflinePending, true);
});

test("mapVgInvoiceResponse handles offline Pending and Error/ERROR", () => {
  const pending = mapVgInvoiceResponse({
    invoiceId: 201,
    registrationStatus: "Pending",
    registrationFic: null,
    iic: null,
  });
  assert.equal(pending.status, FISCAL_STATUS.PENDING);
  assert.equal(pending.isCompleted, false);
  assert.equal(pending.isOfflinePending, true);

  const fields = buildFirebaseFiscalFields(pending, { paymentType: "BankNote", clientRef: "MV:ord-1" });
  assert.equal(fields.fiskalizovan, false);
  assert.equal(fields.fiskalizacijaStatus, FISCAL_STATUS.PENDING);
  assert.equal(fields.fiskalInvoiceId, 201);

  const errUpper = mapVgInvoiceResponse({
    invoiceId: 202,
    registrationStatus: "ERROR",
    registrationError: "Invalid TIN",
  });
  assert.equal(errUpper.status, FISCAL_STATUS.ERROR);
  assert.equal(errUpper.isCompleted, false);
  assert.equal(errUpper.registrationError, "Invalid TIN");
});

test("resolveFiscalStatus handles legacy receipts and expired claim lock as UNKNOWN", () => {
  // Legacy fiskalizovan: true without JIKR -> PENDING
  assert.equal(resolveFiscalStatus({ fiskalizovan: true, fiskalFic: "" }), FISCAL_STATUS.PENDING);
  // Legacy fiskalizovan: true with JIKR -> COMPLETED
  assert.equal(resolveFiscalStatus({ fiskalizovan: true, fiskalFic: "JIKR-OK" }), FISCAL_STATUS.COMPLETED);
  // Legacy with invoiceId only -> PENDING
  assert.equal(resolveFiscalStatus({ fiskalInvoiceId: 55 }), FISCAL_STATUS.PENDING);

  // Active claim stays IN_PROGRESS
  const now = 1_000_000;
  assert.equal(
    resolveFiscalStatus({ fiskalizacijaStatus: FISCAL_STATUS.IN_PROGRESS, fiskalClaimAt: now - 10_000 }, now),
    FISCAL_STATUS.IN_PROGRESS
  );
  // Expired claim MUST become UNKNOWN (never allows blind re-issue!)
  assert.equal(
    resolveFiscalStatus(
      { fiskalizacijaStatus: FISCAL_STATUS.IN_PROGRESS, fiskalClaimAt: now - CLAIM_STALE_MS - 1 },
      now
    ),
    FISCAL_STATUS.UNKNOWN
  );
});

test("mapVgCorrectiveResponse distinguishes Completed, Pending, and Error", () => {
  const corrOk = mapVgCorrectiveResponse({
    invoiceId: 301,
    registrationStatus: "Completed",
    registrationFic: "CORR-FIC",
    totalAmount: -12.5,
  });
  assert.equal(corrOk.stornoStatus, FISCAL_STORNO_STATUS.COMPLETED);
  assert.equal(corrOk.isStornoIssued, true);

  const corrPending = mapVgCorrectiveResponse({
    invoiceId: 302,
    registrationStatus: "Pending",
    registrationFic: null,
  });
  assert.equal(corrPending.stornoStatus, FISCAL_STORNO_STATUS.PENDING);
  assert.equal(corrPending.isStornoIssued, true);

  const corrErr = mapVgCorrectiveResponse({
    invoiceId: 0,
    registrationStatus: "Error",
    registrationError: "Not found",
  });
  assert.equal(corrErr.stornoStatus, FISCAL_STORNO_STATUS.ERROR);
  assert.equal(corrErr.isStornoIssued, false);

  const fields = buildFirebaseCorrectiveFields(corrOk, { method: "delete", nowMs: 123 });
  assert.equal(fields.fiskalStorniran, true);
  assert.equal(fields.fiskalCorrectiveInvoiceId, 301);
  assert.equal(resolveFiscalStornoStatus(fields), FISCAL_STORNO_STATUS.COMPLETED);
});

test("matchInvoiceCandidate prefers exact clientRef in note and flags probable hits", () => {
  const ref = buildClientRef("abc-123");
  assert.equal(ref, "MV:abc-123");
  assert.deepEqual(
    matchInvoiceCandidate({ note: "MV:abc-123", totalAmount: 10 }, { clientRef: ref, expectedTotal: 10 }),
    { exact: true, probable: true }
  );
  // Strict token matching: prefix collisions MUST NOT match!
  assert.equal(matchesClientRef("MV:123", buildClientRef("12")), false);
  assert.equal(matchesClientRef("MV:abc-1234", ref), false);
  assert.equal(matchesClientRef("MV:abc-123_extra", ref), false);
  assert.equal(matchesClientRef("Sto 5; MV:abc-123 | Konobar", ref), true);
  assert.deepEqual(
    matchInvoiceCandidate(
      { note: "MV:abc-1234", totalAmount: 99 },
      { clientRef: ref, expectedTotal: 10 }
    ),
    { exact: false, probable: false }
  );
  assert.deepEqual(
    matchInvoiceCandidate(
      { note: "", totalAmount: 10.0, issuedBy: "op-1", issuedAt: "2026-12-20T19:00:00Z" },
      { clientRef: ref, expectedTotal: 10.0, expectedOperatorUuid: "op-1", minIssuedMs: Date.parse("2026-12-20T18:59:30Z") }
    ),
    { exact: false, probable: true }
  );
  assert.equal(isReceiptFiscalizedOrPending({ fiskalizovan: false, fiskalInvoiceId: 7 }), true);
  assert.equal(isReceiptFiscalizedOrPending({ fiskalizovan: false, fiskalInvoiceId: 0 }), false);
});
