import { useEffect, useState } from "react";
import { onValue, child, update } from "firebase/database";
import { completeOrdersRestoran, completeOrderRef, fiskalSettingsRef, receiptClosingSettingRef, stornoRequestSettingsRef } from "../firebase/refs";
import * as N from "../firebase/nodes";
import { useCurrency } from "../contexts/CurrencyContext";
import { sendStornoRequestPush } from "../utils/kitchenNotifications";
import {
  checkAllPendingInvoices,
  checkPendingCorrectiveStatus,
  checkPendingInvoiceStatus,
  fetchInvoiceCopyPdfUrl,
  fiskalizujRacun,
  flushUnsyncedLocalRecords,
  reconcileUnknownInvoice,
  registerInitialDeposit,
  resetUnknownAfterManualCheck,
} from "../utils/fiskalService";
import {
  FISCAL_STATUS,
  FISCAL_STORNO_STATUS,
  fiscalStatusMeta,
  fiscalStornoMeta,
  isReceiptFiscalizedOrPending,
  needsAttention,
  resolveFiscalStatus,
  resolveFiscalStornoStatus,
} from "../utils/fiskalState";

export default function Racuni() {
  const { formatCurrency } = useCurrency();

useEffect(() => {
  window.scrollTo(0, 0);
}, []);

  const [orders, setOrders] = useState([]);
  const [totalPazar, setTotalPazar] = useState(0);
  const [firstShiftTotal, setFirstShiftTotal] = useState(0);
  const [secondShiftTotal, setSecondShiftTotal] = useState(0);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [isOffline, setIsOffline] = useState(!navigator.onLine);

  const [selectedOrderId, setSelectedOrderId] = useState(null);
  const selectedOrder = selectedOrderId
    ? orders.find((o) => o.id === selectedOrderId) || null
    : null;
  const [fiskalFilter, setFiskalFilter] = useState("all"); // all | pending | attention
  const [showReceiptFilters, setShowReceiptFilters] = useState(true);
  const [allowReceiptClosing, setAllowReceiptClosing] = useState(() => {
    try { return JSON.parse(localStorage.getItem("mv_receipt_policy_cache") || "{}").allowReceiptClosing === true; } catch { return false; }
  });
  const [allowStornoRequests, setAllowStornoRequests] = useState(() => {
    try { return JSON.parse(localStorage.getItem("mv_receipt_policy_cache") || "{}").allowStornoRequests === true; } catch { return false; }
  });
  useEffect(() => onValue(child(fiskalSettingsRef(), "showReceiptFilters"), (snapshot) => {
    const enabled = snapshot.val() !== false;
    setShowReceiptFilters(enabled);
    if (!enabled) setFiskalFilter("all");
  }), []);
  useEffect(() => {
    let cache = {};
    try { cache = JSON.parse(localStorage.getItem("mv_receipt_policy_cache") || "{}"); } catch { cache = {}; }
    const offClosing = onValue(receiptClosingSettingRef(), (snapshot) => {
      const enabled = snapshot.val() === true;
      cache = { ...cache, allowReceiptClosing: enabled };
      localStorage.setItem("mv_receipt_policy_cache", JSON.stringify(cache));
      setAllowReceiptClosing(enabled);
    });
    const offStorno = onValue(child(stornoRequestSettingsRef(), "allowRequests"), (snapshot) => {
      const enabled = snapshot.val() === true;
      cache = { ...cache, allowStornoRequests: enabled };
      localStorage.setItem("mv_receipt_policy_cache", JSON.stringify(cache));
      setAllowStornoRequests(enabled);
    });
    return () => { offClosing(); offStorno(); };
  }, []);
  const [bulkChecking, setBulkChecking] = useState(false);
  const [showRequestForm, setShowRequestForm] = useState(false);
  const [requestReason, setRequestReason] = useState("");
  const [requestError, setRequestError] = useState("");
  const [requestSubmitting, setRequestSubmitting] = useState(false);
  const [toastMsg, setToastMsg] = useState("");
  const [showPaymentPicker, setShowPaymentPicker] = useState(false);
  const [fiskalWorking, setFiskalWorking] = useState(false);
  const [fiskalError, setFiskalError] = useState("");
  const [depositPrompt, setDepositPrompt] = useState(null); // { operatorUuid, paymentType }
  const [depositAmount, setDepositAmount] = useState("0.00");
  const [pdfPreviewUrl, setPdfPreviewUrl] = useState("");

  const currentUser = (() => {
    try { return JSON.parse(localStorage.getItem("user") || "{}"); }
    catch { return {}; }
  })();
  const userRole = currentUser?.titula || currentUser?.role || "";
  const canFiscalizeRole = userRole === "Konobar" || userRole === "Administrator";

  const showToast = (msg, durationMs = 3800) => {
    setToastMsg(msg);
    window.setTimeout(() => setToastMsg(""), durationMs);
  };

  const formatCurrentDateTime = () => {
    const now = new Date();
    const p = (v) => String(v).padStart(2, "0");
    return `${p(now.getDate())}-${p(now.getMonth() + 1)}-${now.getFullYear()} ${p(now.getHours())}:${p(now.getMinutes())}:${p(now.getSeconds())}`;
  };

  const openOrderDetails = (order) => {
    setSelectedOrderId(order?.id || null);
    setShowRequestForm(false);
    setRequestReason("");
    setRequestError("");
    setShowPaymentPicker(false);
    setFiskalError("");
  };

  const closePdfPreview = () => {
    if (pdfPreviewUrl) {
      try { URL.revokeObjectURL(pdfPreviewUrl); } catch { /* ignore */ }
    }
    setPdfPreviewUrl("");
  };

  const runFiscalize = async (order, paymentType) => {
    const uid = currentUser?.uid;
    if (!uid || !order?.id || fiskalWorking) return;
    setFiskalWorking(true);
    setFiskalError("");
    setShowPaymentPicker(false);
    try {
      const res = await fiskalizujRacun({
        waiterUid: uid,
        order,
        paymentType,
      });
      if (res.initialDepositRequired) {
        setDepositAmount("0.00");
        setDepositPrompt({ operatorUuid: res.operatorUuid, paymentType, order });
        return;
      }
      if (res.firebaseSyncFailed) {
        setFiskalError(
          `VG eFiskal je obradio račun (invoiceId: ${res.fiscalFields?.fiskalInvoiceId || "?"}), ali upis u bazu nije uspio: ${res.firebaseSyncError}. Podaci su sačuvani lokalno i biće sinhronizovani automatski — NE izdajte račun ponovo!`
        );
      } else if (res.status === FISCAL_STATUS.PENDING) {
        showToast(
          `Račun je prihvaćen od VG (OFFLINE) i čeka JIKR od Poreske uprave.${res.efiQueueSize > 0 ? ` (u redu na VG: ${res.efiQueueSize})` : ""}`,
          5500
        );
      } else if (res.status === FISCAL_STATUS.COMPLETED) {
        showToast("Račun je uspješno fiskalizovan (JIKR potvrđen)!");
      } else if (res.status === FISCAL_STATUS.ERROR) {
        setFiskalError(
          res.fiscalFields?.fiskalLastError || "VG eFiskal je vratio grešku za ovaj račun."
        );
      }
      if (res.pdfUrl) {
        setPdfPreviewUrl(res.pdfUrl);
      }
    } catch (err) {
      setFiskalError(err?.message || "Greška pri fiskalizaciji.");
    } finally {
      setFiskalWorking(false);
    }
  };

  const handleCheckStatus = async (order) => {
    const uid = currentUser?.uid;
    if (!uid || !order?.id || fiskalWorking) return;
    setFiskalWorking(true);
    setFiskalError("");
    try {
      const res = await checkPendingInvoiceStatus({ waiterUid: uid, order });
      if (res.status === FISCAL_STATUS.COMPLETED) {
        showToast("Fiskalizacija potvrđena — JIKR je stigao!");
      } else if (res.status === FISCAL_STATUS.PENDING) {
        showToast("Račun je i dalje Pending (čeka JIKR od Poreske uprave).", 4500);
      } else {
        setFiskalError(res.fiscalFields?.fiskalLastError || "VG eFiskal je vratio grešku.");
      }
    } catch (err) {
      setFiskalError(err?.message || "Greška pri provjeri statusa.");
    } finally {
      setFiskalWorking(false);
    }
  };

  const handleCheckCorrectiveStatus = async (order) => {
    const uid = currentUser?.uid;
    if (!uid || !order?.id || fiskalWorking) return;
    setFiskalWorking(true);
    setFiskalError("");
    try {
      const res = await checkPendingCorrectiveStatus({ waiterUid: uid, order });
      if (res.stornoStatus === FISCAL_STORNO_STATUS.COMPLETED) {
        showToast("Korektivni račun potvrđen — JIKR je stigao!");
      } else if (res.stornoStatus === FISCAL_STORNO_STATUS.PENDING) {
        showToast("Korektivni račun je i dalje Pending (čeka JIKR od Poreske uprave).", 4500);
      } else {
        setFiskalError(res.correctiveFields?.fiskalCorrectiveError || "VG eFiskal je vratio grešku za korektivni račun.");
      }
    } catch (err) {
      setFiskalError(err?.message || "Greška pri provjeri korektivnog računa.");
    } finally {
      setFiskalWorking(false);
    }
  };

  const handleReconcileUnknown = async (order) => {
    const uid = currentUser?.uid;
    if (!uid || !order?.id || fiskalWorking) return;
    setFiskalWorking(true);
    setFiskalError("");
    try {
      const res = await reconcileUnknownInvoice({ waiterUid: uid, order });
      if (res.found) {
        if (res.status === FISCAL_STATUS.COMPLETED) {
          showToast("Račun je pronađen na VG servisu i povezan (FISKALIZOVAN) — nema duplikata!", 5000);
        } else if (res.status === FISCAL_STATUS.PENDING) {
          showToast("Račun je pronađen na VG servisu i povezan (ČEKA JIKR) — nema duplikata!", 5000);
        } else {
          showToast("Račun je pronađen i status je sinhronizovan sa VG servisom.", 4500);
        }
      } else {
        setFiskalError(res.message || "Račun nije pronađen na VG servisu.");
      }
    } catch (err) {
      setFiskalError(err?.message || "Greška pri provjeri na VG servisu.");
    } finally {
      setFiskalWorking(false);
    }
  };

  const handleManualUnlockUnknown = async (order) => {
    const uid = currentUser?.uid;
    if (!uid || !order?.id || fiskalWorking) return;
    const confirmed = window.confirm(
      "PAŽNJA: Oslobađanje za ponovno slanje koristite SAMO ako ste ručno provjerili u VG portalu da ovaj račun NIJE izdat! U suprotnom može nastati dupli fiskalni račun. Da li želite da nastavite?"
    );
    if (!confirmed) return;
    setFiskalWorking(true);
    setFiskalError("");
    try {
      await resetUnknownAfterManualCheck({ waiterUid: uid, orderId: order.id });
      showToast("Status je vraćen na „Nije fiskalizovan”.");
    } catch (err) {
      setFiskalError(err?.message || "Nije moguće osloboditi račun.");
    } finally {
      setFiskalWorking(false);
    }
  };

  const handleCheckAllPending = async () => {
    const uid = currentUser?.uid;
    if (!uid || bulkChecking) return;
    setBulkChecking(true);
    try {
      const entries = orders.map((order) => ({ waiterUid: uid, order }));
      const res = await checkAllPendingInvoices(entries);
      if (res.checked === 0 && res.flushed === 0) {
        showToast("Nema računa na čekanju za provjeru.");
      } else {
        showToast(
          `Provjereno: ${res.checked} • Fiskalizovano: ${res.completed} • Još čeka: ${res.stillPending}${res.flushed ? ` • Sinhronizovano: ${res.flushed}` : ""}${res.errors ? ` • Greške: ${res.errors}` : ""}`,
          5500
        );
      }
    } catch (err) {
      showToast(`Greška pri provjeri: ${err?.message || "Pokušajte ponovo."}`, 4500);
    } finally {
      setBulkChecking(false);
    }
  };

  const handleDepositSubmit = async () => {
    if (!depositPrompt || fiskalWorking) return;
    setFiskalWorking(true);
    setFiskalError("");
    try {
      await registerInitialDeposit({
        operatorUuid: depositPrompt.operatorUuid,
        amount: parseFloat(String(depositAmount).replace(",", ".")) || 0,
      });
      const pending = depositPrompt;
      setDepositPrompt(null);
      setFiskalWorking(false);
      await runFiscalize(pending.order, pending.paymentType);
    } catch (err) {
      setFiskalError(err?.message || "Greška pri prijavi depozita.");
      setFiskalWorking(false);
    }
  };

  const handleShowExistingPdf = async (order) => {
    if (!order?.fiskalInvoiceId || fiskalWorking) return;
    setFiskalWorking(true);
    setFiskalError("");
    try {
      const url = await fetchInvoiceCopyPdfUrl(order.fiskalInvoiceId);
      setPdfPreviewUrl(url);
    } catch (err) {
      setFiskalError(err?.message || "Greška pri preuzimanju PDF-a.");
    } finally {
      setFiskalWorking(false);
    }
  };

  const handleRequestStorno = async () => {
    if (!selectedOrder || requestSubmitting) return;
    const trimmed = requestReason.trim();
    if (!trimmed) {
      setRequestError("Razlog storniranja je obavezan!");
      return;
    }

    const currentUser = JSON.parse(localStorage.getItem("user") || "{}");
    const uid = currentUser?.uid;
    if (!uid) {
      setRequestError("Korisnik nije prijavljen.");
      return;
    }

    const waiterName = String(
      currentUser?.ime || currentUser?.name || selectedOrder.orderPersonName || "Konobar"
    ).trim();
    const vrijeme = formatCurrentDateTime();

    setRequestSubmitting(true);
    setRequestError("");
    try {
      await update(completeOrderRef(uid, selectedOrder.id), {
        [N.STORNO_ZATRAZENO]: true,
        [N.STORNO_RAZLOG_ZAHTJEVA]: trimmed,
        [N.STORNO_ZATRAZENO_OD]: waiterName,
        [N.STORNO_VRIJEME_ZAHTJEVA]: vrijeme,
      });

      void sendStornoRequestPush({
        waiterId: uid,
        waiterName,
        orderId: selectedOrder.id,
        orderPersonName: selectedOrder.orderPersonName,
        formattedTotal: formatCurrency(selectedOrder.totalPrice),
        reason: trimmed,
      });

      setShowRequestForm(false);
      setRequestReason("");
      showToast("Zahtjev za storniranje je poslat administratorima.");
    } catch (err) {
      setRequestError(`Greška prilikom slanja zahtjeva: ${err?.message || "Pokušajte ponovo."}`);
    } finally {
      setRequestSubmitting(false);
    }
  };

  const parseCompletedTime = (status) => {
    if (!status) return 0;

    try {
      const raw = status.replace("Complete", "").trim();
      const match = raw.match(/^(\d{1,2})[-./](\d{1,2})[-./](\d{4})[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?/);
      if (match) {
        return new Date(
          Number(match[3]), Number(match[2]) - 1, Number(match[1]),
          Number(match[4]), Number(match[5]), Number(match[6] || 0)
        ).getTime();
      }
      const direct = new Date(raw).getTime();
      return Number.isFinite(direct) ? direct : 0;
    } catch {
      return 0;
    }
  };

  const formatReceiptDate = (timestamp) => {
    const date = new Date(timestamp);
    const weekdays = ["Nedelja", "Ponedeljak", "Utorak", "Srijeda", "Četvrtak", "Petak", "Subota"];
    const day = String(date.getDate()).padStart(2, "0");
    const month = String(date.getMonth() + 1).padStart(2, "0");
    return `${weekdays[date.getDay()]}, ${day}/${month}/${date.getFullYear()}`;
  };

  const getReceiptItems = (order) => {
    const names = String(order?.name || "").split(/\r?\n/);
    const descriptions = String(order?.description || "").split(/\r?\n/);
    return names.map((name, index) => ({
      name: name.trim(),
      description: String(descriptions[index] || "").trim(),
    })).filter((item) => item.name || item.description);
  };

  useEffect(() => {

    const user = JSON.parse(localStorage.getItem("user"));
    const uid = user?.uid;

    if (!uid) {
      setLoading(false);
      setError("Korisnik nije prijavljen");
      return;
    }

    const ordersRef = child(completeOrdersRestoran(), uid);
    let timeout = setTimeout(() => {
      setLoading(false);
      setError("Nema konekcije ili server ne odgovara");
    }, 10000);

    const unsubOrders = onValue(ordersRef, (snapshot) => {

      clearTimeout(timeout);

      setLoading(false);
      setError(null);

      if (!snapshot.exists()) {
        setOrders([]);
        setTotalPazar(0);
        setFirstShiftTotal(0);
        setSecondShiftTotal(0);
        return;
      }

      const data = snapshot.val();

      let list = [];
      let totalSum = 0;
      let firstShiftSum = 0;
      let secondShiftSum = 0;

      Object.keys(data).forEach(orderId => {
        const order = data[orderId];

        list.push({
          id: orderId,
          ...order
        });

        // Stornirani računi se ne uračunavaju u smjenske zarade.
        if (!order.obrisano) {
          const price = parseFloat(order.totalPrice || 0);
          if (!isNaN(price)) {
            totalSum += price;
            if (String(order.smjena).toUpperCase() === "I") firstShiftSum += price;
            else if (String(order.smjena).toUpperCase() === "II") secondShiftSum += price;
          }
        }
      });

      list.sort((a, b) =>
        parseCompletedTime(b.status) - parseCompletedTime(a.status)
      );

      setOrders(list);
      setTotalPazar(totalSum);
      setFirstShiftTotal(firstShiftSum);
      setSecondShiftTotal(secondShiftSum);
    });

    return () => {
      clearTimeout(timeout);
      unsubOrders();
    };

  }, []);

  const isOrderPendingAny = (o) =>
    (!o.obrisano && resolveFiscalStatus(o) === FISCAL_STATUS.PENDING && Number(o.fiskalInvoiceId || 0) > 0) ||
    (resolveFiscalStornoStatus(o) === FISCAL_STORNO_STATUS.PENDING && Number(o.fiskalCorrectiveInvoiceId || 0) > 0);
  const isOrderAttentionAny = (o) =>
    (!o.obrisano && needsAttention(o)) ||
    resolveFiscalStornoStatus(o) === FISCAL_STORNO_STATUS.PENDING ||
    resolveFiscalStornoStatus(o) === FISCAL_STORNO_STATUS.ERROR ||
    resolveFiscalStornoStatus(o) === FISCAL_STORNO_STATUS.UNKNOWN ||
    resolveFiscalStornoStatus(o) === FISCAL_STORNO_STATUS.IN_PROGRESS;

  const pendingCount = orders.filter(isOrderPendingAny).length;
  const attentionCount = orders.filter(isOrderAttentionAny).length;

  const filteredOrders = orders.filter((order) => {
    if (!showReceiptFilters) return true;
    if (fiskalFilter === "pending") return isOrderPendingAny(order);
    if (fiskalFilter === "attention") return isOrderAttentionAny(order);
    return true;
  });

  const orderGroups = [];
  filteredOrders.forEach((order) => {
    const timestamp = parseCompletedTime(order.status);
    const date = new Date(timestamp);
    const dateKey = Number.isNaN(date.getTime()) || timestamp <= 0
      ? "unknown-date"
      : `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
    let group = orderGroups[orderGroups.length - 1];
    if (!group || group.key !== dateKey) {
      group = {
        key: dateKey,
        title: dateKey === "unknown-date" ? "Datum nije dostupan" : formatReceiptDate(timestamp),
        orders: [],
      };
      orderGroups.push(group);
    }
    group.orders.push(order);
  });

  useEffect(() => {
    const handleOnline = () => {
      setIsOffline(false);
      void flushUnsyncedLocalRecords();
    };
    const handleOffline = () => setIsOffline(true);

    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);

    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, []);

  // Automatically flush unsynced VG responses and poll Pending invoices when online.
  useEffect(() => {
    const uid = currentUser?.uid;
    if (!uid || isOffline) return;

    const runAutoSync = () => {
      if (document.visibilityState === "hidden" || !navigator.onLine) return;
      void flushUnsyncedLocalRecords();
      const pending = orders.filter(
        (o) =>
          (!o.obrisano && resolveFiscalStatus(o) === FISCAL_STATUS.PENDING && Number(o.fiskalInvoiceId || 0) > 0) ||
          (resolveFiscalStornoStatus(o) === FISCAL_STORNO_STATUS.PENDING && Number(o.fiskalCorrectiveInvoiceId || 0) > 0)
      );
      if (pending.length > 0) {
        void checkAllPendingInvoices(pending.map((order) => ({ waiterUid: uid, order })));
      }
    };

    const timer = window.setInterval(runAutoSync, 60000);
    window.addEventListener("visibilitychange", runAutoSync);
    window.addEventListener("online", runAutoSync);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("visibilitychange", runAutoSync);
      window.removeEventListener("online", runAutoSync);
    };
  }, [currentUser?.uid, isOffline, orders]);

if (loading) {
  return (
    <div
      style={{
        height: "100vh",
        display: "flex",
        justifyContent: "center",
        alignItems: "center",
        background: "#f2f2f2",
        flexDirection: "column",
        gap: 10
      }}
    >

      <div
        style={{
          width: 50,
          height: 50,
          border: "5px solid #ccc",
          borderTop: "5px solid #2c2c44",
          borderRadius: "50%",
          animation: "spin 1s linear infinite"
        }}
      />

      <div
        style={{
          fontSize: 13,
          color: "#666"
        }}
      >
        Učitavanje podataka...
      </div>


      <style>
        {`
          @keyframes spin {
            0% { 
              transform: rotate(0deg); 
            }

            100% { 
              transform: rotate(360deg); 
            }
          }
        `}
      </style>

    </div>
  );
}

  return (
  <div style={{
  height: "100vh",
  background: "#f1f5f9",
  padding: "clamp(12px, 2.5vw, 28px)",
      fontFamily: "Inter, ui-sans-serif, system-ui, sans-serif",
      overflow: "hidden",
      display: "flex",
      flexDirection: "column"
    }}>

      {isOffline && (
        <div style={{
          background: "#ffcc00",
          color: "#333",
          padding: 10,
          borderRadius: 10,
          marginBottom: 10,
          textAlign: "center",
          fontSize: 13,
          fontWeight: "bold"
        }}>
          Nema internet konekcije — podaci se neće osvježavati
        </div>
      )}

      {error && (
        <div style={{
          background: "#ffdddd",
          color: "#a10000",
          padding: 10,
          borderRadius: 10,
          marginBottom: 10,
          textAlign: "center",
          fontSize: 13
        }}>
          {error}
        </div>
      )}

      <div style={{
        background: "linear-gradient(135deg, #123d32, #176b55)",
        color: "white",
        padding: "20px 24px",
        borderRadius: 20,
        marginBottom: 12,
        textAlign: "center",
        boxShadow: "0 4px 12px rgba(0,0,0,0.15)"
      }}>
        <div style={{ fontSize: 12, opacity: 0.8, letterSpacing: ".12em", fontWeight: 800 }}>
          PAZAR
        </div>
        <div style={{ fontSize: "clamp(28px, 5vw, 38px)", fontWeight: "bold", marginTop: 5 }}>
          {formatCurrency(totalPazar)}
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginTop: 12 }}>
          <div style={{ borderTop: "1px solid rgba(255,255,255,.25)", paddingTop: 8 }}>
            <div style={{ fontSize: 11, opacity: 0.82, fontWeight: 800 }}>I-smjena</div>
            <div style={{ fontSize: "clamp(16px, 3.5vw, 21px)", fontWeight: 750, marginTop: 3 }}>
              {formatCurrency(firstShiftTotal)}
            </div>
          </div>
          <div style={{ borderTop: "1px solid rgba(255,255,255,.25)", paddingTop: 8 }}>
            <div style={{ fontSize: 11, opacity: 0.82, fontWeight: 800 }}>II-smjena</div>
            <div style={{ fontSize: "clamp(16px, 3.5vw, 21px)", fontWeight: 750, marginTop: 3 }}>
              {formatCurrency(secondShiftTotal)}
            </div>
          </div>
        </div>
      </div>

      {showReceiptFilters && <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginBottom: 10 }}>
        {[
          { key: "all", label: `Svi (${orders.length})` },
          { key: "pending", label: `Čeka JIKR (${pendingCount})` },
          { key: "attention", label: `Greška / Provjera (${attentionCount})` },
        ].map((chip) => {
          const active = fiskalFilter === chip.key;
          return (
            <button
              key={chip.key}
              type="button"
              onClick={() => setFiskalFilter(chip.key)}
              style={{
                padding: "7px 12px",
                borderRadius: 999,
                border: active ? "1.5px solid #176b55" : "1px solid #cbd5e1",
                background: active ? "#176b55" : "white",
                color: active ? "white" : "#334155",
                fontSize: 12,
                fontWeight: 800,
                cursor: "pointer",
              }}
            >
              {chip.label}
            </button>
          );
        })}
        {pendingCount > 0 && (
          <button
            type="button"
            disabled={bulkChecking || isOffline}
            onClick={() => void handleCheckAllPending()}
            style={{
              marginLeft: "auto",
              padding: "7px 12px",
              borderRadius: 999,
              border: "1px solid #F59E0B",
              background: "#FEF3C7",
              color: "#92400E",
              fontSize: 12,
              fontWeight: 800,
              cursor: bulkChecking ? "wait" : "pointer",
            }}
          >
            {bulkChecking ? "Provjeravam…" : `Provjeri sve na čekanju (${pendingCount})`}
          </button>
        )}
      </div>}

      <div style={{
        flex: 1,
        overflowY: "auto",
        display: "flex",
        flexDirection: "column",
        gap: 22,
        padding: "2px 3px 24px"
      }}>

        {orderGroups.length === 0 && (
          <div style={{ background: "white", padding: 18, borderRadius: 14, color: "#64748b", textAlign: "center", fontSize: 14 }}>
            Nema računa za izabrani filter.
          </div>
        )}

        {orderGroups.map((group) => (
          <section key={group.key} style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, padding: "4px 2px" }}>
              <h2 style={{ margin: 0, color: "#173c32", fontSize: 15, fontWeight: 850, letterSpacing: ".01em" }}>{group.title}</h2>
              <span style={{ padding: "4px 9px", borderRadius: 999, background: "#e3eee9", color: "#36584b", fontSize: 11, fontWeight: 750, whiteSpace: "nowrap" }}>{group.orders.length} računa</span>
            </div>
            <div style={{ display: "grid", gap: 10 }}>
              {group.orders.map(order => {
                const isStorniran = order.obrisano === true;
                const isStornoRequested = !isStorniran && order[N.STORNO_ZATRAZENO] === true;
                const fStatus = resolveFiscalStatus(order);
                const fMeta = fiscalStatusMeta(fStatus);
                const fsStatus = resolveFiscalStornoStatus(order);
                const fsMeta = fiscalStornoMeta(fsStatus);
                const showFiscalBadge = fStatus !== FISCAL_STATUS.NONE;
                return (
          <div
            key={order.id}
            onClick={() => {
              openOrderDetails(order);
            }}
            style={{
              background: isStornoRequested ? "#FFFBEB" : "white",
              borderRadius: 16,
              padding: "15px 16px",
              boxShadow: isStornoRequested
                ? "0 4px 14px rgba(217, 119, 6, 0.14)"
                : "0 3px 12px rgba(15, 45, 35, 0.06)",
              border: isStornoRequested ? "1.5px solid #F59E0B" : "1px solid #e2eae6",
              borderLeft: isStornoRequested ? "5px solid #D97706" : "4px solid #176b55",
              cursor: "pointer",
              transition: "transform .16s ease, box-shadow .16s ease"
            }}
          >
            {isStorniran && (
              <div style={{ color: "#C62828", fontWeight: 800, fontSize: 12, marginBottom: 4, letterSpacing: ".05em" }}>
                STORNIRAN
              </div>
            )}
            {isStornoRequested && (
              <div style={{
                display: "inline-block",
                marginBottom: 8,
                padding: "4px 10px",
                borderRadius: 6,
                background: "#FEF3C7",
                border: "2px dashed #D97706",
                color: "#B45309",
                fontWeight: 900,
                fontSize: 11,
                letterSpacing: ".08em",
              }}>
                STORNIRANJE ZATRAŽENO
              </div>
            )}
            {showFiscalBadge && (
              <div style={{
                display: "inline-block",
                marginBottom: 8,
                marginLeft: isStornoRequested ? 6 : 0,
                padding: "4px 10px",
                borderRadius: 999,
                background: fMeta.bg,
                border: `1px solid ${fMeta.border}`,
                color: fMeta.color,
                fontWeight: 800,
                fontSize: 11,
              }}>
                {fStatus === FISCAL_STATUS.COMPLETED ? "✓ " : fStatus === FISCAL_STATUS.PENDING ? "⏳ " : fStatus === FISCAL_STATUS.ERROR || fStatus === FISCAL_STATUS.UNKNOWN ? "⚠ " : ""}
                {fMeta.label}{order.fiskalInvoiceNumber ? ` • ${order.fiskalInvoiceNumber}` : order.fiskalInvoiceId > 0 ? ` • #${order.fiskalInvoiceId}` : ""}
              </div>
            )}
            {fsMeta && (
              <div style={{
                display: "inline-block",
                marginBottom: 8,
                marginLeft: 6,
                padding: "4px 10px",
                borderRadius: 999,
                background: fsMeta.bg,
                border: `1px solid ${fsMeta.border}`,
                color: fsMeta.color,
                fontWeight: 800,
                fontSize: 11,
              }}>
                {fsMeta.label}{order.fiskalCorrectiveInvoiceNumber ? ` • ${order.fiskalCorrectiveInvoiceNumber}` : ""}
              </div>
            )}
            <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 8, marginBottom: 6 }}>
              <div style={{ minWidth: 0, fontWeight: "bold", overflowWrap: "anywhere" }}>
                {order.orderPersonName}
              </div>
              <span style={{ flex: "0 0 auto", padding: "4px 9px", borderRadius: 999, background: "#e3eee9", color: "#36584b", fontSize: 11, fontWeight: 800, whiteSpace: "nowrap" }}>
                {String(order.smjena).toUpperCase() === "I"
                  ? "I-smjena"
                  : String(order.smjena).toUpperCase() === "II"
                    ? "II-smjena"
                    : "Smjena nije zabilježena"}
              </span>
            </div>
			
			
	{order.addittionalInfo && (
  <div style={{
    marginTop: 6,
    display: "inline-block",
    background: "#eef2ff",
    color: "#3730a3",
    fontSize: 11,
    padding: "4px 8px",
    borderRadius: 999,
    border: "1px solid #c7d2fe",
    fontWeight: 500,
    maxWidth: "100%",
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis"
  }}>
     {order.addittionalInfo}
  </div>
)}
			
			
			
			

            <div style={{ fontSize: 13, whiteSpace: "pre-wrap" }}>
              {order.name}
            </div>
            {order.obrisano && (order.stornirao || order.razlogStorniranja || order.vrijemeStorniranja) && (
              <div style={{ marginTop: 8, padding: "8px 10px", borderRadius: 10, background: "#fff1f1", color: "#9F2D2D", fontSize: 12, lineHeight: 1.5 }}>
                {order.stornirao && <div>Stornirao: {order.stornirao}</div>}
                {order.razlogStorniranja && <div>Razlog: {order.razlogStorniranja}</div>}
                {order.vrijemeStorniranja && <div>Vrijeme: {order.vrijemeStorniranja}</div>}
              </div>
            )}

            {isStornoRequested && (order[N.STORNO_RAZLOG_ZAHTJEVA] || order[N.STORNO_VRIJEME_ZAHTJEVA]) && (
              <div style={{ marginTop: 8, padding: "8px 10px", borderRadius: 10, background: "#FEF3C7", border: "1px solid #FDE68A", color: "#92400E", fontSize: 12, lineHeight: 1.5 }}>
                {order[N.STORNO_RAZLOG_ZAHTJEVA] && <div>Razlog zahtjeva: {order[N.STORNO_RAZLOG_ZAHTJEVA]}</div>}
                {order[N.STORNO_VRIJEME_ZAHTJEVA] && <div>Zatraženo: {order[N.STORNO_VRIJEME_ZAHTJEVA]}</div>}
              </div>
            )}

            <div style={{
              display: "flex",
              justifyContent: "space-between",
              marginTop: 10
            }}>
              <div style={{ fontSize: 12, opacity: 0.6 }}>
                {order.status}
              </div>

              <div style={{ fontWeight: "bold", color: isStorniran ? "#C62828" : isStornoRequested ? "#B45309" : "inherit" }}>
                {formatCurrency(order.totalPrice)}
              </div>
            </div>
          </div>
                );
              })}
            </div>
          </section>
        ))}
      </div>

      {selectedOrder && (
        <div style={{
          position: "fixed",
          inset: 0,
          zIndex: 1200,
          background: "rgba(0,0,0,0.6)",
          display: "flex",
          alignItems: "flex-end",
          padding: "12px 12px 0"
        }}
        onClick={() => setSelectedOrderId(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              background: "white",
              width: "100%",
              maxWidth: 680,
              maxHeight: "88dvh",
              overflowY: "auto",
              margin: "0 auto",
              padding: 20,
              borderTopLeftRadius: 20,
              borderTopRightRadius: 20,
              boxShadow: "0 -16px 45px rgba(15, 45, 35, .18)"
            }}
          >
            <h3 style={{ color: selectedOrder.obrisano ? "#C62828" : "#173C32" }}>{selectedOrder.orderPersonName}</h3>
{selectedOrder.obrisano && (
  <div style={{ background: "#FFF5F5", border: "1px solid #FFCDD2", borderRadius: 10, padding: "10px 12px", marginBottom: 10 }}>
    <div style={{ color: "#C62828", fontWeight: 800, fontSize: 13, marginBottom: 4 }}>STORNIRAN</div>
    {selectedOrder.razlogStorniranja && (
      <div style={{ fontSize: 13, color: "#C62828" }}>Razlog: {selectedOrder.razlogStorniranja}</div>
    )}
    {selectedOrder.stornirao && (
      <div style={{ fontSize: 12, color: "#9F2D2D", marginTop: 3 }}>Stornirao: {selectedOrder.stornirao}</div>
    )}
    {selectedOrder.vrijemeStorniranja && (
      <div style={{ fontSize: 11, color: "#C62828", opacity: 0.7, marginTop: 2 }}>Stornirano: {selectedOrder.vrijemeStorniranja}</div>
    )}
  </div>
)}

{!selectedOrder.obrisano && selectedOrder[N.STORNO_ZATRAZENO] === true && (
  <div style={{ background: "#FEF3C7", border: "1.5px solid #F59E0B", borderRadius: 10, padding: "10px 12px", marginBottom: 10 }}>
    <div style={{ color: "#B45309", fontWeight: 900, fontSize: 13, letterSpacing: ".06em", marginBottom: 4 }}>STORNIRANJE ZATRAŽENO</div>
    {selectedOrder[N.STORNO_RAZLOG_ZAHTJEVA] && (
      <div style={{ fontSize: 13, color: "#92400E" }}>Razlog: {selectedOrder[N.STORNO_RAZLOG_ZAHTJEVA]}</div>
    )}
    {selectedOrder[N.STORNO_VRIJEME_ZAHTJEVA] && (
      <div style={{ fontSize: 11, color: "#92400E", opacity: 0.8, marginTop: 2 }}>Zatraženo: {selectedOrder[N.STORNO_VRIJEME_ZAHTJEVA]}</div>
    )}
  </div>
)}

{selectedOrder.addittionalInfo && (
  <div style={{
    marginTop: 8,
    marginBottom: 10,
    background: "#f1f5f9",
    border: "1px solid #e2e8f0",
    padding: "8px 10px",
    borderRadius: 10,
    fontSize: 13,
    color: "#334155",
    lineHeight: 1.4
  }}>
    <div style={{
      fontSize: 11,
      fontWeight: "bold",
      color: "#64748b",
      marginBottom: 4
    }}>
      DODATNE INFORMACIJE
    </div>

    {selectedOrder.addittionalInfo}
  </div>
)}
			
            <div style={{ marginTop: 14 }}>
              <div style={{ margin: "0 0 8px 2px", color: "#64748b", fontSize: 11, fontWeight: 800, letterSpacing: ".1em" }}>NARUČENI ARTIKLI</div>
              <div style={{ display: "grid", gap: 8 }}>
                {getReceiptItems(selectedOrder).map((item, index) => (
                  <div key={`${index}-${item.name}`} style={{ padding: "11px 13px", border: "1px solid #e2eae6", borderRadius: 12, background: "#f8fbf9" }}>
                    {item.name && <div style={{ color: "#173c32", fontSize: 15, fontWeight: 800, lineHeight: 1.35 }}>{item.name}</div>}
                    {item.description && <div style={{ marginTop: 4, color: "#64736c", fontSize: 13, lineHeight: 1.45 }}>{item.description}</div>}
                  </div>
                ))}
              </div>
            </div>

            <div style={{
              marginTop: 10,
              fontSize: 13,
              opacity: 0.7
            }}>
              {selectedOrder.status}
            </div>

            <div style={{
              marginTop: 10,
              fontWeight: "bold",
              fontSize: 18
            }}>
              {formatCurrency(selectedOrder.totalPrice)}
            </div>

            {(() => {
              const sStatus = resolveFiscalStatus(selectedOrder);
              const sMeta = fiscalStatusMeta(sStatus);
              const ssStatus = resolveFiscalStornoStatus(selectedOrder);
              const ssMeta = fiscalStornoMeta(ssStatus);
              const hasInvoiceId = Number(selectedOrder.fiskalInvoiceId || 0) > 0;
              const canIssue =
                !selectedOrder.obrisano &&
                allowReceiptClosing &&
                (sStatus === FISCAL_STATUS.NONE || sStatus === FISCAL_STATUS.ERROR) &&
                !hasInvoiceId;

              return (
                <>
                  {(sStatus !== FISCAL_STATUS.NONE || ssMeta) && (
                    <div
                      style={{
                        marginTop: 14,
                        padding: 12,
                        borderRadius: 12,
                        background: sMeta.bg,
                        border: `1px solid ${sMeta.border}`,
                      }}
                    >
                      <div style={{ color: sMeta.color, fontWeight: 800, fontSize: 12 }}>
                        {sStatus === FISCAL_STATUS.COMPLETED ? "✓ " : sStatus === FISCAL_STATUS.PENDING ? "⏳ " : sStatus === FISCAL_STATUS.ERROR || sStatus === FISCAL_STATUS.UNKNOWN ? "⚠ " : ""}
                        {sMeta.label}
                      </div>
                      {selectedOrder.fiskalInvoiceNumber && (
                        <div style={{ fontSize: 12, color: "#173c32", marginTop: 4 }}>
                          Broj računa: {selectedOrder.fiskalInvoiceNumber}
                        </div>
                      )}
                      {hasInvoiceId && (
                        <div style={{ fontSize: 11, color: "#36584b", marginTop: 2 }}>
                          VG invoiceId: {selectedOrder.fiskalInvoiceId}
                          {selectedOrder.fiskalRegistrationStatus ? ` • Status: ${selectedOrder.fiskalRegistrationStatus}` : ""}
                        </div>
                      )}
                      {selectedOrder.fiskalIic && (
                        <div style={{ fontSize: 11, color: "#36584b", marginTop: 2, overflowWrap: "anywhere" }}>
                          IKOF: {selectedOrder.fiskalIic}
                        </div>
                      )}
                      {selectedOrder.fiskalFic ? (
                        <div style={{ fontSize: 11, color: "#36584b", marginTop: 2, overflowWrap: "anywhere" }}>
                          JIKR: {selectedOrder.fiskalFic}
                        </div>
                      ) : (
                        sStatus === FISCAL_STATUS.PENDING && (
                          <div style={{ fontSize: 11, color: "#92400E", marginTop: 4, fontWeight: 700 }}>
                            JIKR još nije stigao od Poreske uprave (offline račun).
                          </div>
                        )
                      )}
                      {selectedOrder.fiskalLastError && sStatus !== FISCAL_STATUS.COMPLETED && (
                        <div style={{ fontSize: 11, color: "#991B1B", marginTop: 4, fontWeight: 700 }}>
                          {selectedOrder.fiskalLastError}
                        </div>
                      )}
                      {selectedOrder.fiskalLastCheckAt > 0 && (
                        <div style={{ fontSize: 10, color: "#475569", marginTop: 4 }}>
                          Zadnja provjera: {new Date(selectedOrder.fiskalLastCheckAt).toLocaleString()}
                        </div>
                      )}

                      {sStatus === FISCAL_STATUS.PENDING && hasInvoiceId && (
                        <button
                          type="button"
                          disabled={fiskalWorking || isOffline}
                          onClick={() => void handleCheckStatus(selectedOrder)}
                          style={{ marginTop: 10, width: "100%", padding: "11px 14px", borderRadius: 10, border: 0, background: "#D97706", color: "white", fontWeight: 800, fontSize: 14, cursor: fiskalWorking ? "wait" : "pointer" }}
                        >
                          {fiskalWorking ? "Provjeravam…" : "Provjeri status (JIKR)"}
                        </button>
                      )}

                      {sStatus === FISCAL_STATUS.UNKNOWN && canFiscalizeRole && (
                        <div style={{ display: "grid", gap: 8, marginTop: 10 }}>
                          <button
                            type="button"
                            disabled={fiskalWorking || isOffline}
                            onClick={() => void handleReconcileUnknown(selectedOrder)}
                            style={{ width: "100%", padding: "11px 14px", borderRadius: 10, border: 0, background: "#B91C1C", color: "white", fontWeight: 800, fontSize: 14, cursor: fiskalWorking ? "wait" : "pointer" }}
                          >
                            {fiskalWorking ? "Provjeravam na VG…" : "Provjeri s VG (bez duplikata)"}
                          </button>
                          <button
                            type="button"
                            disabled={fiskalWorking}
                            onClick={() => void handleManualUnlockUnknown(selectedOrder)}
                            style={{ width: "100%", padding: "9px 14px", borderRadius: 10, border: "1px solid #991B1B", background: "white", color: "#991B1B", fontWeight: 700, fontSize: 12, cursor: "pointer" }}
                          >
                            Potvrđeno u VG da NIJE izdat — oslobodi za novo slanje
                          </button>
                        </div>
                      )}

                      {hasInvoiceId && (sStatus === FISCAL_STATUS.COMPLETED || sStatus === FISCAL_STATUS.PENDING) && (
                        <button
                          type="button"
                          disabled={fiskalWorking}
                          onClick={() => void handleShowExistingPdf(selectedOrder)}
                          style={{ marginTop: 10, width: "100%", padding: "11px 14px", borderRadius: 10, border: 0, background: "#176b55", color: "white", fontWeight: 800, fontSize: 14, cursor: fiskalWorking ? "wait" : "pointer" }}
                        >
                          {fiskalWorking ? "Preuzimanje PDF-a…" : "Prikaži fiskalni PDF"}
                        </button>
                      )}

                      {ssMeta && (
                        <div style={{ marginTop: 10, padding: "8px 10px", borderRadius: 8, background: ssMeta.bg, border: `1px solid ${ssMeta.border}`, fontSize: 11, color: ssMeta.color, fontWeight: 800 }}>
                          <div>
                            {ssMeta.label}
                            {selectedOrder.fiskalCorrectiveInvoiceNumber ? ` • ${selectedOrder.fiskalCorrectiveInvoiceNumber}` : ""}
                            {selectedOrder.fiskalCorrectiveFic ? ` • JIKR: ${selectedOrder.fiskalCorrectiveFic}` : ""}
                          </div>
                          {ssStatus === FISCAL_STORNO_STATUS.PENDING && Number(selectedOrder.fiskalCorrectiveInvoiceId || 0) > 0 && (
                            <button
                              type="button"
                              disabled={fiskalWorking || isOffline}
                              onClick={() => void handleCheckCorrectiveStatus(selectedOrder)}
                              style={{ marginTop: 8, width: "100%", padding: "9px 12px", borderRadius: 8, border: 0, background: "#D97706", color: "white", fontWeight: 800, fontSize: 12, cursor: fiskalWorking ? "wait" : "pointer" }}
                            >
                              {fiskalWorking ? "Provjeravam…" : "Provjeri korektivni JIKR"}
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {canIssue && (
                    <div style={{ marginTop: 14 }}>
                      {!showPaymentPicker ? (
                        <button
                          type="button"
                          disabled={fiskalWorking || isOffline}
                          onClick={() => { setShowPaymentPicker(true); setFiskalError(""); }}
                          style={{ width: "100%", padding: "12px 16px", borderRadius: 12, border: 0, background: isOffline ? "#94a3b8" : "#176b55", color: "white", fontWeight: 800, fontSize: 15, cursor: fiskalWorking ? "wait" : "pointer" }}
                        >
                          {fiskalWorking ? "Fiskalizacija u toku…" : isOffline ? "Nema veze sa VG servisom" : sStatus === FISCAL_STATUS.ERROR ? "Pokušaj ponovo (Zaključi račun)" : "Zaključi račun"}
                        </button>
                      ) : (
                        <div style={{ padding: 12, borderRadius: 12, background: "#eef6f2", border: "1px solid #b9d8ca" }}>
                          <div style={{ fontSize: 13, fontWeight: 800, color: "#173c32", marginBottom: 8 }}>Izaberite način plaćanja:</div>
                          <div style={{ display: "flex", gap: 8 }}>
                            <button
                              type="button"
                              disabled={fiskalWorking}
                              onClick={() => void runFiscalize(selectedOrder, "BankNote")}
                              style={{ flex: 1, padding: "11px 0", borderRadius: 10, border: 0, background: "#176b55", color: "white", fontWeight: 800, fontSize: 14, cursor: "pointer" }}
                            >
                              Gotovina
                            </button>
                            <button
                              type="button"
                              disabled={fiskalWorking}
                              onClick={() => void runFiscalize(selectedOrder, "Card")}
                              style={{ flex: 1, padding: "11px 0", borderRadius: 10, border: 0, background: "#1686B6", color: "white", fontWeight: 800, fontSize: 14, cursor: "pointer" }}
                            >
                              Kartica
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </>
              );
            })()}

            {fiskalError && (
              <div role="alert" style={{ marginTop: 10, padding: "10px 12px", borderRadius: 10, background: "#fff0ef", border: "1px solid #ffcdd2", color: "#b71c1c", fontSize: 13, fontWeight: 700 }}>
                {fiskalError}
              </div>
            )}

            {allowStornoRequests && !selectedOrder.obrisano && selectedOrder[N.STORNO_ZATRAZENO] !== true && (
              <div style={{ marginTop: 16, borderTop: "1px solid #e2eae6", paddingTop: 14 }}>
                {!showRequestForm ? (
                  <button
                    type="button"
                    onClick={() => {
                      setShowRequestForm(true);
                      setRequestReason("");
                      setRequestError("");
                    }}
                    style={{
                      width: "100%",
                      padding: "12px 16px",
                      borderRadius: 12,
                      border: "1.5px solid #F59E0B",
                      background: "#FFFBEB",
                      color: "#B45309",
                      fontWeight: 800,
                      fontSize: 14,
                      cursor: "pointer",
                    }}
                  >
                    Zatraži storniranje
                  </button>
                ) : (
                  <div style={{ background: "#FFFBEB", border: "1.5px solid #F59E0B", borderRadius: 12, padding: 14 }}>
                    {isReceiptFiscalizedOrPending(selectedOrder) && (
                      <div style={{ marginBottom: 8, padding: "7px 10px", borderRadius: 8, background: "#FEF3C7", border: "1px solid #F59E0B", color: "#92400E", fontSize: 12, fontWeight: 700 }}>
                        Napomena: ovaj račun je fiskalizovan — administrator će izvršiti i fiskalni storno (korektivni račun).
                      </div>
                    )}
                    <label style={{ display: "block", fontSize: 13, fontWeight: 800, color: "#92400E", marginBottom: 6 }}>
                      Razlog storniranja *
                    </label>
                    <textarea
                      rows={3}
                      value={requestReason}
                      onChange={(e) => {
                        setRequestReason(e.target.value);
                        if (requestError) setRequestError("");
                      }}
                      placeholder="Unesite razlog zašto tražite storniranje…"
                      disabled={requestSubmitting}
                      style={{
                        width: "100%",
                        padding: "10px 12px",
                        borderRadius: 10,
                        border: "1px solid #F59E0B",
                        background: "white",
                        fontSize: 14,
                        resize: "vertical",
                        boxSizing: "border-box",
                        fontFamily: "inherit",
                      }}
                    />
                    {requestError && (
                      <div style={{ color: "#C62828", fontSize: 12, marginTop: 6, fontWeight: 700 }}>
                        {requestError}
                      </div>
                    )}
                    <div style={{ display: "flex", gap: 10, marginTop: 12 }}>
                      <button
                        type="button"
                        disabled={requestSubmitting}
                        onClick={() => {
                          setShowRequestForm(false);
                          setRequestError("");
                        }}
                        style={{
                          flex: 1,
                          padding: "10px 0",
                          borderRadius: 10,
                          border: "1px solid #d6dde2",
                          background: "white",
                          fontWeight: 700,
                          fontSize: 13,
                          cursor: "pointer",
                        }}
                      >
                        Odustani
                      </button>
                      <button
                        type="button"
                        disabled={requestSubmitting}
                        onClick={handleRequestStorno}
                        style={{
                          flex: 1,
                          padding: "10px 0",
                          borderRadius: 10,
                          border: "none",
                          background: "#D97706",
                          color: "white",
                          fontWeight: 800,
                          fontSize: 13,
                          cursor: "pointer",
                        }}
                      >
                        {requestSubmitting ? "Slanje..." : "Pošalji zahtjev"}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

          </div>
        </div>
      )}

      {depositPrompt && (
        <div style={{ position: "fixed", inset: 0, zIndex: 1400, background: "rgba(0,0,0,0.65)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
          <div style={{ background: "white", borderRadius: 18, padding: 20, width: "100%", maxWidth: 420, boxShadow: "0 20px 60px rgba(0,0,0,0.35)" }}>
            <h3 style={{ margin: "0 0 8px", color: "#173c32" }}>Inicijalni depozit</h3>
            <p style={{ margin: "0 0 12px", fontSize: 13, color: "#52665e", lineHeight: 1.45 }}>
              VG eFiskal zahtijeva unos početnog depozita za današnji dan (npr. 0.00):
            </p>
            <input
              type="text"
              inputMode="decimal"
              value={depositAmount}
              disabled={fiskalWorking}
              onChange={(e) => setDepositAmount(e.target.value)}
              style={{ width: "100%", boxSizing: "border-box", padding: "10px 12px", borderRadius: 10, border: "1px solid #cfe0d8", fontSize: 15 }}
            />
            <div style={{ display: "flex", gap: 8, marginTop: 14 }}>
              <button type="button" disabled={fiskalWorking} onClick={() => setDepositPrompt(null)} style={{ flex: 1, padding: "10px 0", borderRadius: 10, border: "1px solid #d6dde2", background: "white", fontWeight: 700, cursor: "pointer" }}>Odustani</button>
              <button type="button" disabled={fiskalWorking} onClick={() => void handleDepositSubmit()} style={{ flex: 1, padding: "10px 0", borderRadius: 10, border: 0, background: "#176b55", color: "white", fontWeight: 800, cursor: "pointer" }}>{fiskalWorking ? "Slanje…" : "Potvrdi"}</button>
            </div>
          </div>
        </div>
      )}

      {pdfPreviewUrl && (
        <div onClick={closePdfPreview} style={{ position: "fixed", inset: 0, zIndex: 1500, background: "rgba(0,0,0,0.75)", display: "flex", alignItems: "center", justifyContent: "center", padding: 14 }}>
          <div onClick={(e) => e.stopPropagation()} style={{ background: "white", borderRadius: 16, width: "100%", maxWidth: 520, height: "86dvh", display: "flex", flexDirection: "column", overflow: "hidden", boxShadow: "0 24px 70px rgba(0,0,0,0.45)" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "12px 16px", borderBottom: "1px solid #e2eae6" }}>
              <strong style={{ color: "#173c32", fontSize: 15 }}>Fiskalni račun (PDF)</strong>
              <div style={{ display: "flex", gap: 8 }}>
                <a href={pdfPreviewUrl} download="fiskalni-racun.pdf" style={{ padding: "6px 12px", borderRadius: 8, background: "#176b55", color: "white", textDecoration: "none", fontSize: 13, fontWeight: 700 }}>Preuzmi</a>
                <button type="button" onClick={closePdfPreview} style={{ padding: "6px 12px", borderRadius: 8, border: "1px solid #d6dde2", background: "white", fontWeight: 700, cursor: "pointer" }}>Zatvori</button>
              </div>
            </div>
            <iframe title="Fiskalni račun PDF" src={pdfPreviewUrl} style={{ flex: 1, width: "100%", border: 0 }} />
          </div>
        </div>
      )}

      {toastMsg && (
        <div
          role="status"
          style={{
            position: "fixed",
            bottom: 24,
            left: "50%",
            transform: "translateX(-50%)",
            zIndex: 1900,
            background: "#173c32",
            color: "white",
            padding: "12px 20px",
            borderRadius: 12,
            boxShadow: "0 10px 28px rgba(0,0,0,0.28)",
            fontSize: 13,
            fontWeight: 700,
            maxWidth: "90vw",
            textAlign: "center",
          }}
        >
          {toastMsg}
        </div>
      )}

    </div>
  );
}
