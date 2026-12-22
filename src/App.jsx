import { BrowserRouter, Routes, Route, Navigate, useLocation, useNavigate } from "react-router-dom";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { child, get, onValue } from "firebase/database";
import { onAuthStateChanged } from "firebase/auth";
import { onMessage } from "firebase/messaging";

import Login from "./pages/Login";
import Dashboard from "./pages/Dashboard";
import Stats from "./pages/Stats";
import Racuni from "./pages/Racuni";
import Kitchen from "./pages/Kitchen";
import MjesecniIzvjestaj from "./pages/mjesecniIzvjestaj";
import Konobari from "./pages/konobari";
import Naruci from "./pages/Naruci";
import Admin from "./pages/Admin";
import SettingsAdmin from "./pages/SettingsAdmin";
import Obracun from "./pages/Obracun";
import About from "./pages/about";
import Uslovi from "./pages/Uslovi";
import Politika from "./pages/Politika";
import QrMenu from "./pages/QrMenu";
import { appUpdateRestoran, infoConnected, usersRestoran } from "./firebase/refs";
import { auth, getMessagingSafe } from "./firebase/config";
import { APP_VERSION } from "./config/appVersion";
import { CurrencyProvider } from "./contexts/CurrencyContext";
import {
  isNewOrderTitle,
  isStornoRequestTitle,
  markOrderNotifiedFromFcm,
  playNewOrderSound,
  showSingleWebNotification,
  stornoRequestTag,
  dismissStornoRequestNotification,
} from "./utils/kitchenNotifications";

const getUser = () => {
  try {
    const loginMigrationKey = "manual_login_required_v2";
    if (localStorage.getItem(loginMigrationKey) !== "done") {
      localStorage.removeItem("user");
      localStorage.setItem(loginMigrationKey, "done");
    }

    const data = localStorage.getItem("user");
    if (!data || data === "undefined" || data === "null") return null;
    return JSON.parse(data);
  } catch {
    return null;
  }
};

// PROTECTED ROUTE
const ProtectedRoute = ({ user, children, allowedRoles }) => {
  if (!user) {
    return <Navigate to="/" replace />;
  }
  if (allowedRoles && !allowedRoles.includes(user.titula)) {
    return <main role="alert" style={{ minHeight: "100vh", display: "grid", placeItems: "center", padding: 24, color: "#17231f", fontFamily: "Inter,system-ui,sans-serif" }}>Nemate pravo pristupa!</main>;
  }
  return children;
};

const isDashboardPath = (pathname) => {
  if (!pathname) return false;
  const clean = pathname.replace(/\/+$/, "").toLowerCase();
  return clean === "/dashboard" || clean.endsWith("/dashboard");
};

function DashboardBackGuard() {
  const location = useLocation();
  const navigate = useNavigate();
  const isDashboardRef = useRef(false);
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;

  // Keep ref updated with whether current page is dashboard
  isDashboardRef.current = isDashboardPath(location.pathname);

  useEffect(() => {
    // Whenever we arrive on dashboard, push state to trap browser back button
    if (isDashboardPath(location.pathname)) {
      window.history.pushState({ dashboardTrap: true }, "", window.location.href);
    }
  }, [location.pathname]);

  useEffect(() => {
    const handlePopState = () => {
      // If user was on dashboard when they clicked Back:
      if (isDashboardRef.current) {
        // Trap user on dashboard - do not allow leaving dashboard via Back button:
        window.history.pushState({ dashboardTrap: true }, "", window.location.href);
        navigateRef.current("/dashboard", { replace: true });
      }
    };

    // Attach once at window level so it is NEVER unmounted while navigating back
    window.addEventListener("popstate", handlePopState);
    return () => {
      window.removeEventListener("popstate", handlePopState);
    };
  }, []);

  return null;
}

function AppNavigateListener() {
  const navigate = useNavigate();

  useEffect(() => {
    const handleNavigate = (event) => {
      const targetUrl = event?.detail?.url;
      if (targetUrl) {
        navigate(targetUrl);
      }
    };
    window.addEventListener("app-navigate-url", handleNavigate);
    return () => window.removeEventListener("app-navigate-url", handleNavigate);
  }, [navigate]);

  return null;
}

export default function App() {
  
  const [user, setUser] = useState(getUser());
  const [versionBlockReason, setVersionBlockReason] = useState("");
  const [internetAvailable, setInternetAvailable] = useState(() => navigator.onLine);
  const [databaseConnected, setDatabaseConnected] = useState(false);
  const [connectionStartupTimedOut, setConnectionStartupTimedOut] = useState(false);
  const [connectionLossConfirmed, setConnectionLossConfirmed] = useState(false);
  const [connectionMessageVisible, setConnectionMessageVisible] = useState(false);
  const hasConnectedToDatabase = useRef(false);
  const [firebaseAuthUser, setFirebaseAuthUser] = useState(null);
  const [firebaseAuthReady, setFirebaseAuthReady] = useState(false);
  const firebaseAuthUid = firebaseAuthUser?.uid ?? null;
  const verifiedUser = firebaseAuthReady && firebaseAuthUid && user?.uid === firebaseAuthUid
    ? user
    : null;
  const activeUser = firebaseAuthReady ? verifiedUser : user;
  const connectionUnavailable = (connectionLossConfirmed && (!internetAvailable || !databaseConnected))
    || (!databaseConnected && connectionStartupTimedOut);
  const connectionMessage = !internetAvailable ? "Nema konekcije" : "Nema konekcije, povezujem se...";

  useEffect(() => {
    let startupTimer;
    let connectionLossTimer;
    const waitForInitialConnection = () => {
      window.clearTimeout(startupTimer);
      startupTimer = window.setTimeout(() => {
        if (!hasConnectedToDatabase.current && navigator.onLine) {
          setConnectionStartupTimedOut(true);
          setConnectionMessageVisible(true);
        }
      }, 5000);
    };
    const hideMessage = () => {
      window.clearTimeout(startupTimer);
      window.clearTimeout(connectionLossTimer);
      setConnectionLossConfirmed(false);
      setConnectionMessageVisible(false);
    };
    const confirmLostConnectionAfterDelay = () => {
      window.clearTimeout(connectionLossTimer);
      connectionLossTimer = window.setTimeout(() => {
        setConnectionLossConfirmed(true);
        setConnectionMessageVisible(true);
      }, 1800);
    };
    const handleOnline = () => setInternetAvailable(true);
    const handleOffline = () => {
      setInternetAvailable(false);
      setDatabaseConnected(false);
      confirmLostConnectionAfterDelay();
    };
    if (navigator.onLine) waitForInitialConnection();
    else confirmLostConnectionAfterDelay();
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    const unsubscribe = onValue(infoConnected(), (snapshot) => {
      const connected = snapshot.val() === true;
      setDatabaseConnected(connected);
      if (connected && navigator.onLine) {
        hasConnectedToDatabase.current = true;
        setConnectionStartupTimedOut(false);
        hideMessage();
      } else if (!navigator.onLine) {
        confirmLostConnectionAfterDelay();
      } else if (hasConnectedToDatabase.current) {
        confirmLostConnectionAfterDelay();
      } else {
        waitForInitialConnection();
      }
    }, () => {
      setDatabaseConnected(false);
      if (hasConnectedToDatabase.current) confirmLostConnectionAfterDelay();
      else if (navigator.onLine) waitForInitialConnection();
      else confirmLostConnectionAfterDelay();
    });
    return () => {
      window.clearTimeout(startupTimer);
      window.clearTimeout(connectionLossTimer);
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (!connectionUnavailable) return undefined;
    const rootOverflow = document.documentElement.style.overflow;
    const bodyOverflow = document.body.style.overflow;
    document.documentElement.style.overflow = "hidden";
    document.body.style.overflow = "hidden";
    return () => {
      document.documentElement.style.overflow = rootOverflow;
      document.body.style.overflow = bodyOverflow;
    };
  }, [connectionUnavailable]);

  useEffect(() => {
    let active = true;

    const unsubscribe = onAuthStateChanged(auth, async (authUser) => {
      if (!active) return;
      setFirebaseAuthUser(authUser);

      if (!authUser) {
        setUser(null);
        setFirebaseAuthReady(true);
        return;
      }

      // Firebase Auth remembers the session. Restore the matching profile too,
      // in case localStorage was cleared by the browser or is unavailable.
      const cachedUser = getUser();
      if (cachedUser?.uid === authUser.uid) {
        setUser(cachedUser);
        setFirebaseAuthReady(true);
        return;
      }

      setFirebaseAuthReady(false);
      try {
        const snapshot = await get(child(usersRestoran(), authUser.uid));
        if (!active) return;

        if (snapshot.exists()) {
          const restoredUser = { ...snapshot.val(), uid: authUser.uid };
          try {
            localStorage.setItem("user", JSON.stringify(restoredUser));
          } catch (storageError) {
            console.info("Profil nije moguće sačuvati u localStorage:", storageError);
          }
          setUser(restoredUser);
        } else {
          setUser(null);
        }
      } catch (error) {
        if (!active) return;
        console.error("Obnova profila prijavljenog korisnika nije uspjela:", error);
        setUser(cachedUser?.uid === authUser.uid ? cachedUser : null);
      } finally {
        if (active) setFirebaseAuthReady(true);
      }
    });

    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (!user || !firebaseAuthReady) {
      setVersionBlockReason("");
      return;
    }

    if (!firebaseAuthUid) {
      setVersionBlockReason("");
      return;
    }

    const unsubscribe = onValue(appUpdateRestoran(), (snapshot) => {
      const version = String(snapshot.child("versionCode").val() ?? "").trim();
      if (!version) {
        setVersionBlockReason("Na serveru nije podešena važeća verzija WEB aplikacije. Pristup je blokiran dok se verzija ne podesi.");
      } else if (version !== APP_VERSION) {
        setVersionBlockReason(`WEB verzija ${APP_VERSION} nije važeća. Korišćenje aplikacije je blokirano. Potrebna je verzija ${version}.`);
      } else {
        setVersionBlockReason("");
      }
    }, (error) => {
      console.error("Version check failed:", error);
    });

    return unsubscribe;
  }, [user, firebaseAuthReady, firebaseAuthUid]);

useEffect(() => {
  const syncUser = () => setUser(getUser());

  window.addEventListener("storage", syncUser);
  window.addEventListener("user-logout", syncUser);
  window.addEventListener("user-login", syncUser);

  syncUser();

  return () => {
    window.removeEventListener("storage", syncUser);
    window.removeEventListener("user-logout", syncUser);
    window.removeEventListener("user-login", syncUser);
  };
}, []);

  useEffect(() => {
    if (!firebaseAuthReady || !firebaseAuthUid || !user) return undefined;
    let unsubMessage = null;
    let cancelled = false;

    getMessagingSafe().then((messaging) => {
      if (cancelled || !messaging) return;
      unsubMessage = onMessage(messaging, (payload) => {
        const title = payload?.data?.title || payload?.notification?.title || "Nova narudžba";
        const body = payload?.data?.body || payload?.notification?.body || "";
        const type = payload?.data?.type || "";
        const orderId = payload?.data?.orderId || "";
        const department = payload?.data?.department || "";
        const isNewOrder = type === "new_order" || isNewOrderTitle(title);

        if (isNewOrder) {
          const cleanPath = window.location.pathname.replace(/\/+$/, "").toLowerCase();
          const onKitchenScreen = cleanPath === "/kitchen" || cleanPath.endsWith("/kitchen");
          const visible = document.visibilityState === "visible";
          const role = user?.titula || "";
          const roleAllowed =
            (role === "Kuhinja" && (!department || department === "food")) ||
            (role === "Sank" && (!department || department === "drinks"));

          if (!onKitchenScreen || !visible || !roleAllowed) return;
          if (!markOrderNotifiedFromFcm(orderId, title, body)) return;

          if (navigator.vibrate) navigator.vibrate([0, 400, 200, 400]);
          void playNewOrderSound();
          void showSingleWebNotification({ title, body, url: "/kitchen" });
          window.dispatchEvent(
            new CustomEvent("kitchen-new-order-fcm", {
              detail: { orderId, title, body, department },
            })
          );
          return;
        }

        if (type === "storno_resolved") {
          void dismissStornoRequestNotification(payload?.data?.userId, orderId);
          return;
        }
        if (type === "storno_approved") {
          void dismissStornoRequestNotification(payload?.data?.userId, orderId);
          void showSingleWebNotification({ title, body, url: "/Racuni", tag: `storno-approved:${orderId}` });
          return;
        }
        const isStornoRequest = type === "storno_request" || isStornoRequestTitle(title);
        if (isStornoRequest) {
          const role = user?.titula || user?.role || "";
          if (role !== "Administrator") return;
          const waiterId = String(payload?.data?.userId || "").trim();
          const params = new URLSearchParams();
          if (waiterId) params.set("waiter", waiterId);
          if (orderId) params.set("orderId", orderId);
          if (!waiterId && !orderId) params.set("stornoRequest", "1");
          void showSingleWebNotification({
            title,
            body: body || "Zatraženo storniranje računa.",
            url: `/konobari?${params.toString()}`,
            tag: stornoRequestTag(waiterId, orderId),
          });
          return;
        }

        void showSingleWebNotification({
          title,
          body: body || "Vaša narudžba je spremna!",
          url: "/Racuni",
        });
      });
    });

    return () => {
      cancelled = true;
      if (typeof unsubMessage === "function") unsubMessage();
    };
  }, [firebaseAuthReady, firebaseAuthUid, user]);

  return (
    <BrowserRouter>
      <DashboardBackGuard />
      <AppNavigateListener />
      <div inert={connectionUnavailable}>
      <CurrencyProvider enabled={Boolean(verifiedUser)}>
      {verifiedUser && versionBlockReason ? (
        <main style={{ minHeight: "100vh", display: "grid", placeItems: "center", padding: 24, background: "#f4f7f6", fontFamily: "Inter,system-ui,sans-serif", color: "#17231f" }}>
          <section role="alert" aria-labelledby="version-block-title" style={{ width: "100%", maxWidth: 480, padding: 28, borderRadius: 18, background: "white", border: "1px solid #e2eae6", boxShadow: "0 18px 50px #173d3118", textAlign: "center" }}>
            <div aria-hidden="true" style={{ width: 48, height: 48, margin: "0 auto 14px", display: "grid", placeItems: "center", borderRadius: 14, background: "#fff0ef", color: "#a32d31", fontSize: 25, fontWeight: 800 }}>!</div>
            <h1 id="version-block-title" style={{ margin: "0 0 10px", fontSize: 23 }}>Pristup WEB aplikaciji je blokiran</h1>
            <p style={{ margin: 0, color: "#62736c", lineHeight: 1.55 }}>{versionBlockReason}</p>
          </section>
        </main>
      ) : <Routes>

        {/* LOGIN */}
        <Route
          path="/"
          element={
            activeUser ? <Navigate to="/dashboard" replace /> : <Login />
          }
        />

        {/* PROTECTED ROUTES */}
        <Route
          path="/dashboard"
          element={
            <ProtectedRoute user={activeUser}>
              <Dashboard />
            </ProtectedRoute>
          }
        />

        <Route
          path="/stats"
          element={
            <ProtectedRoute user={activeUser} allowedRoles={["Administrator"]}>
              <Stats />
            </ProtectedRoute>
          }
        />

        <Route
          path="/Racuni"
          element={
            <ProtectedRoute user={activeUser}>
              <Racuni />
            </ProtectedRoute>
          }
        />

        <Route
          path="/kitchen"
          element={
            <ProtectedRoute user={activeUser}>
              <Kitchen />
            </ProtectedRoute>
          }
        />

        <Route
          path="/mjesecniIzvjestaj"
          element={
            <ProtectedRoute user={activeUser} allowedRoles={["Administrator"]}>
              <MjesecniIzvjestaj />
            </ProtectedRoute>
          }
        />

        <Route
          path="/konobari"
          element={
            <ProtectedRoute user={activeUser} allowedRoles={["Administrator"]}>
              <Konobari />
            </ProtectedRoute>
          }
        />

       <Route
  path="/order"
  element={
    <ProtectedRoute user={activeUser}>
      <Naruci />
    </ProtectedRoute>
  }
/>

        <Route
          path="/info"
          element={
            <ProtectedRoute user={activeUser}>
              <h1>Informacije</h1>
            </ProtectedRoute>
          }
        />

        <Route
          path="/about"
          element={
            <ProtectedRoute user={activeUser}>
              <About />
            </ProtectedRoute>
          }
        />

        <Route
          path="/qr-menu"
          element={
            <ProtectedRoute user={activeUser}>
              <QrMenu />
            </ProtectedRoute>
          }
        />

        <Route path="/uslovi" element={<Uslovi />} />
        <Route path="/politika" element={<Politika />} />

        <Route
          path="/admin"
          element={
            <ProtectedRoute user={activeUser} allowedRoles={["Administrator"]}>
              <Admin />
            </ProtectedRoute>
          }
        />

        <Route
          path="/settings-admin"
          element={
            <ProtectedRoute user={activeUser} allowedRoles={["Administrator"]}>
              <SettingsAdmin />
            </ProtectedRoute>
          }
        />

        <Route
          path="/obracun"
          element={
            <ProtectedRoute user={activeUser} allowedRoles={["Administrator", "Konobar"]}>
              <Obracun />
            </ProtectedRoute>
          }
        />

        {/* fallback */}
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>}
      </CurrencyProvider>
      </div>
      {connectionUnavailable && <div aria-hidden="true" style={{ position: "fixed", zIndex: 9998, inset: 0, background: "rgba(255, 193, 7, .22)", backdropFilter: "blur(2px)", cursor: "wait" }} />}
      {connectionUnavailable && connectionMessageVisible && <>
        <div role="status" aria-live="polite" style={{ position: "fixed", zIndex: 9999, top: 10, left: "50%", transform: "translateX(-50%)", display: "flex", alignItems: "center", justifyContent: "center", gap: 10, width: "max-content", maxWidth: "calc(100% - 24px)", boxSizing: "border-box", border: "1px solid #e6b800", borderRadius: 12, padding: "10px 16px", background: "#fff3cd", color: "#664d03", boxShadow: "0 4px 16px #0002", fontWeight: 800, textAlign: "center", whiteSpace: "normal" }}>
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path className="wifi-wave wifi-wave-1" d="M2.5 8.5a15 15 0 0 1 19 0" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            <path className="wifi-wave wifi-wave-2" d="M5.8 12a9.8 9.8 0 0 1 12.4 0" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            <path className="wifi-wave wifi-wave-3" d="M9.2 15.5a4.7 4.7 0 0 1 5.6 0" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            <circle cx="12" cy="19" r="1.4" fill="currentColor" />
          </svg>
          <span>{connectionMessage}</span>
        </div>
      </>}
    </BrowserRouter>
  );
}
