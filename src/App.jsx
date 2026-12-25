import { useState, useEffect, useCallback } from 'react';
import TableManager from './components/TableManager';
import SecurityLockdown from './components/SecurityLockdown';
import UpdateBanner from './components/UpdateBanner';
import PinPad from './components/PinPad';
import Registration from './Registration';
import PaymentScreen from './components/PaymentScreen';
import CustomerPortal from './components/CustomerPortal';
import POS from './POS';
import AdminDashboard from './AdminDashboard';
import InventoryManager from './InventoryManager';
import { supabase } from './supabaseClient'; // Added Supabase client for real-time listener sync
import { logAuditEvent } from './utils/authService';

const ipcRenderer = typeof window !== 'undefined' && window.require ? window.require('electron').ipcRenderer : null;

// Renderer role gating (defence-in-depth; main process / RLS remain authoritative).
// Legacy 'captain' staff keep POS access as non-managers - they are not locked out,
// but captain is no longer an assignable role (Manager/Cashier only in staff UI).
const MANAGER_SCREENS = ['pos', 'dashboard', 'inventory', 'tables', 'registration'];
const normalizeRole = (user) => String(user?.role || '').trim().toLowerCase();
const isManagerUser = (user) => normalizeRole(user) === 'manager';
function safeAudit(entry) {
  try {
    const r = logAuditEvent(entry);
    if (r && typeof r.catch === 'function') r.catch(() => { });
  } catch { }
}

export default function App() {
  const [isHardwareValid, setIsHardwareValid] = useState(null); 
  const [isRegistered, setIsRegistered] = useState(null); 
  const [licenseInfo, setLicenseInfo] = useState(null);
  const [currentUser, setCurrentUser] = useState(null);
  
  const [currentScreen, setCurrentScreen] = useState('pos'); 
  const [activeTicketId, setActiveTicketId] = useState(null);
  const [showPaymentModal, setShowPaymentModal] = useState(false);
  const [lockReason, setLockReason] = useState('');

  // Auto-updater states
  const [updateStatus, setUpdateStatus] = useState('idle'); 
  const [downloadPercent, setDownloadPercent] = useState(0);

  // Check if URL has table or restaurant params (Customer QR Scan View)
  const searchParams = new URLSearchParams(window.location.search);
  const isCustomerView = searchParams.has('res_id') || searchParams.has('table_id');

  const checkLicenseAndSecurity = useCallback(async () => {
    try {
      let hwRes = null;
      if (ipcRenderer && ipcRenderer.invoke) {
        hwRes = await ipcRenderer.invoke('verify-hardware');
      } else if (window.electronAPI && window.electronAPI.verifyHardware) {
        hwRes = await window.electronAPI.verifyHardware();
      } else {
        // Browser dev mode fallback
        const localVal = localStorage.getItem('dine360_is_registered');
        const planExpiry = localStorage.getItem('dine360_plan_expiry_date');
        const diffMs = planExpiry ? (new Date(planExpiry) - new Date()) : (7 * 24 * 60 * 60 * 1000);
        const daysLeft = Math.max(0, Math.ceil(diffMs / (1000 * 60 * 60 * 24)));
        const isExp = daysLeft <= 0;

        hwRes = {
          activated: localVal === 'true',
          isValid: true,
          licenseInfo: {
            isRegistered: localVal === 'true',
            restaurantId: localStorage.getItem('dine360_restaurant_id') || 'D360-RJY-1997',
            restaurantName: localStorage.getItem('dine360_restaurant_name') || 'Royal Spice POS',
            ownerName: localStorage.getItem('dine360_owner_name') || 'Owner',
            planStatus: isExp ? 'expired' : 'trial',
            daysRemaining: daysLeft,
            isExpired: isExp,
            autoLoginEnabled: false
          }
        };
      }

      if (hwRes && (hwRes.reason === 'hardware_mismatch' || hwRes.isValid === false)) {
        setIsHardwareValid(false);
        setIsRegistered(false);
        return;
      }

      const info = hwRes?.licenseInfo || {};
      setLicenseInfo(info);

      if (info.restaurantId) {
        localStorage.setItem('dine360_restaurant_id', info.restaurantId);
      }
      if (info.restaurantName) {
        localStorage.setItem('dine360_restaurant_name', info.restaurantName);
      }
      if (info.ownerName) {
        localStorage.setItem('dine360_owner_name', info.ownerName);
      }
      if (info.location) {
        localStorage.setItem('dine360_location', info.location);
      }
      if (info.branch) {
        localStorage.setItem('dine360_branch', info.branch);
      }
      if (info.phone) {
        localStorage.setItem('dine360_phone', info.phone);
      }

      if (hwRes && hwRes.activated === true && info.isRegistered) {
        setIsHardwareValid(true);
        setIsRegistered(true);
        // Never auto-login as manager on app start; require staff PIN entry
        try {
          const { data: { session } } = await supabase.auth.getSession();
          if (session?.access_token && session?.refresh_token) {
            if (ipcRenderer?.invoke) await ipcRenderer.invoke('set-supabase-session', session);
            else if (window.electronAPI?.setSupabaseSession) await window.electronAPI.setSupabaseSession(session);
          }
        } catch { }
      } else {
        setIsHardwareValid(true);
        setIsRegistered(false);
      }
    } catch (err) {
      console.error('Error during boot security verification:', err);
      setIsHardwareValid(true);
      setIsRegistered(false);
    }
  }, []);

  useEffect(() => {
    let isMounted = true;
    async function runBootCheck() {
      if (isMounted) {
        await checkLicenseAndSecurity();
      }
    }
    runBootCheck();
    return () => {
      isMounted = false;
    };
  }, [checkLicenseAndSecurity]);

  // Keep main-process Supabase session in step with renderer auth.
  // On sign-out we push null; current main returns success:false for null
  // (harmless), and the manual main.js edit makes null clear its session.
  useEffect(() => {
    const { data: listener } = supabase.auth.onAuthStateChange(async (_event, session) => {
      try {
        if (ipcRenderer?.invoke) await ipcRenderer.invoke('set-supabase-session', session);
        else if (window.electronAPI?.setSupabaseSession) await window.electronAPI.setSupabaseSession(session);
      } catch { }
    });
    return () => listener?.subscription?.unsubscribe?.();
  }, []);

  // Global Realtime Listener scoped to active restaurant
  useEffect(() => {
    const activeResId = licenseInfo?.restaurantId;
    if (!activeResId) return;

    const channel = supabase
      .channel(`global-orders-${activeResId}`)
      .on(
        'postgres_changes',
        {
          event: 'INSERT',
          schema: 'public',
          table: 'restaurant_orders',
          filter: `restaurant_id=eq.${activeResId}`
        },
        (payload) => {
          console.log('Live new order captured for restaurant:', activeResId, payload.new);
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [licenseInfo?.restaurantId]);

  // Listen for OTA Auto-Updater IPC events
  useEffect(() => {
    if (ipcRenderer) {
      const handleAvailable = () => setUpdateStatus('downloading');
      const handleProgress = (event, percent) => {
        setUpdateStatus('downloading');
        setDownloadPercent(percent);
      };
      const handleDownloaded = () => setUpdateStatus('ready');

      ipcRenderer.on('update-available', handleAvailable);
      ipcRenderer.on('update-progress', handleProgress);
      ipcRenderer.on('update-downloaded', handleDownloaded);

      return () => {
        ipcRenderer.removeListener('update-available', handleAvailable);
        ipcRenderer.removeListener('update-progress', handleProgress);
        ipcRenderer.removeListener('update-downloaded', handleDownloaded);
      };
    } else if (window.electronAPI) {
      const cleanAvail = window.electronAPI.onUpdateAvailable?.(() => setUpdateStatus('downloading'));
      const cleanProg = window.electronAPI.onUpdateProgress?.((pct) => {
        setUpdateStatus('downloading');
        setDownloadPercent(pct);
      });
      const cleanDown = window.electronAPI.onUpdateDownloaded?.(() => setUpdateStatus('ready'));
      return () => {
        cleanAvail?.();
        cleanProg?.();
        cleanDown?.();
      };
    }
  }, []);

  const handleUnlock = (user) => {
    // No manager-PIN verify lives in App.jsx (PinPad/authService own it, incl.
    // any lockout there); here we only accept a well-formed unlocked user.
    if (!user || !(user.user_id || user.id) || !normalizeRole(user)) {
      setLockReason('Invalid staff login. Enter Staff PIN to unlock.');
      setCurrentUser(null);
      return;
    }
    const normalized = { ...user, role: normalizeRole(user) };
    setLockReason('');
    setCurrentUser(normalized);
    safeAudit({
      staff_id: normalized.user_id || normalized.id,
      staff_name: normalized.name,
      staff_role: normalized.role,
      action: 'staff_unlock',
      details: `${normalized.name} unlocked the terminal`
    });
    // Keep non-managers (cashier / legacy captain) strictly on POS
    if (!isManagerUser(normalized)) {
      setCurrentScreen('pos');
    }
  };

  const handleNavigate = async (screen) => {
    if (screen === 'lock') {
      if (currentUser) {
        safeAudit({
          staff_id: currentUser.user_id,
          staff_name: currentUser.name,
          staff_role: currentUser.role,
          action: 'manual_lock',
          details: `${currentUser.name} locked the terminal`
        });
      }
      setLockReason('Terminal locked. Enter Staff PIN to unlock.');
      setCurrentUser(null);
      return;
    }

    if (screen === 'logout') {
      if (currentUser) {
        safeAudit({
          staff_id: currentUser.user_id,
          staff_name: currentUser.name,
          staff_role: currentUser.role,
          action: 'staff_logout',
          details: `${currentUser.name} signed out to PIN screen`
        });
      }
      setLockReason('');
      setCurrentUser(null);
      setCurrentScreen('pos');
      return;
    }

    if (screen === 'device-logout') {
      if (!isManagerUser(currentUser)) {
        safeAudit({ staff_id: currentUser?.user_id, staff_name: currentUser?.name, staff_role: currentUser?.role, action: 'unauthorized_navigation', details: `Blocked device-logout for role ${currentUser?.role || 'none'}` });
        return;
      }
      // Device logout must clear renderer + main/SQLite together, otherwise
      // main keeps the old restaurant/session and next boot diverges.
      // reset-registration deletes only app_settings registration keys
      // (incl. profile/tax/printer settings + supabase_auth_session);
      // it does NOT delete menu/inventory, bills/tickets or staff.
      try { await supabase.auth.signOut(); } catch { }
      try {
        if (ipcRenderer?.invoke) await ipcRenderer.invoke('reset-registration');
        else if (window.electronAPI?.resetRegistration) await window.electronAPI.resetRegistration();
      } catch (err) {
        console.warn('Device logout reset-registration warning:', err);
      }
      try {
        Object.keys(localStorage)
          .filter((k) => k.startsWith('dine360_'))
          .forEach((k) => localStorage.removeItem(k));
      } catch { }
      setLicenseInfo(null);
      setLockReason('');
      setCurrentUser(null);
      setIsRegistered(false);
      setCurrentScreen('pos');
      return;
    }

    if (screen === 'subscription' || screen === 'payment') {
      if (!isManagerUser(currentUser)) {
        safeAudit({ staff_id: currentUser?.user_id, staff_name: currentUser?.name, staff_role: currentUser?.role, action: 'unauthorized_navigation', details: `Blocked ${screen} for role ${currentUser?.role || 'none'}` });
        return;
      }
      setShowPaymentModal(true);
      return;
    }

    if (!isManagerUser(currentUser)) {
      if (screen !== 'pos') {
        safeAudit({ staff_id: currentUser?.user_id, staff_name: currentUser?.name, staff_role: currentUser?.role, action: 'unauthorized_navigation', details: `Blocked ${screen} for role ${currentUser?.role || 'none'}` });
      }
      setCurrentScreen('pos');
      return;
    }

    if (!MANAGER_SCREENS.includes(screen)) {
      setCurrentScreen('pos');
      return;
    }
    setCurrentScreen(screen);
  };

  // If URL has table_id or res_id, render Customer Digital Menu & Booking Portal directly
  if (isCustomerView) {
    return <CustomerPortal />;
  }

  // 1. Loading state during hardware & activation check
  if (isHardwareValid === null || isRegistered === null) {
    return (
      <div className="min-h-screen bg-slate-950 flex flex-col items-center justify-center text-slate-100 font-sans">
        <div className="w-10 h-10 border-4 border-amber-500 border-t-transparent rounded-full animate-spin mb-3"></div>
        <p className="text-xs text-slate-400 font-medium">Connecting Terminal & Cloud License...</p>
      </div>
    );
  }

  // 2. Hardware mismatch security lockdown screen
  if (isHardwareValid === false) {
    return (
      <SecurityLockdown 
        onResetActivation={async () => { 
          try {
            if (ipcRenderer && ipcRenderer.invoke) {
              await ipcRenderer.invoke('reset-registration');
            } else if (window.electronAPI?.resetRegistration) {
              await window.electronAPI.resetRegistration();
            }
          } catch (err) {
            console.warn('Reset registration warning:', err);
          }
          localStorage.removeItem('dine360_is_registered');
          localStorage.removeItem('dine360_restaurant_id');
          setIsHardwareValid(true); 
          setIsRegistered(false); 
        }} 
      />
    );
  }

  // 3. Unregistered device setup screen
  if (isRegistered === false) {
    return (
      <Registration 
        onRegistered={() => { 
          checkLicenseAndSecurity(); 
        }} 
        onNavigate={handleNavigate} 
      />
    );
  }

  // 4. Trial or Subscription Plan Expired -> Show Payment Screen
  if (licenseInfo?.isExpired === true || (showPaymentModal && isManagerUser(currentUser))) {
    return (
      <PaymentScreen
        licenseInfo={licenseInfo}
        onPaymentSuccess={() => {
          setShowPaymentModal(false);
          checkLicenseAndSecurity();
        }}
        onLogout={() => {
          setShowPaymentModal(false);
          setIsRegistered(false);
        }}
      />
    );
  }

  // 5. Explicit Staff Lockout / Startup PIN Screen
  if (!currentUser) {
    return (
      <PinPad
        onUnlock={handleUnlock}
        restaurantName={licenseInfo?.restaurantName || localStorage.getItem('dine360_restaurant_name') || 'Dine360 POS'}
        lockReason={lockReason}
      />
    );
  }

  // 6. Authenticated POS application views (Non-managers restricted strictly to POS)
  const activeScreen = isManagerUser(currentUser) && MANAGER_SCREENS.includes(currentScreen) ? currentScreen : 'pos';

  return (
    <div className="min-h-screen flex flex-col bg-slate-950 text-slate-100 font-sans">
      <UpdateBanner updateStatus={updateStatus} downloadPercent={downloadPercent} />
      
      {/* Top Header Trial / Subscription Banner */}
      <div className="bg-slate-900 border-b border-slate-800/80 px-4 py-1.5 flex items-center justify-between text-xs">
        <div className="flex items-center gap-3">
          <span className="font-bold text-white flex items-center gap-1.5">
            <span className="w-2 h-2 rounded-full bg-emerald-400"></span>
            {licenseInfo?.restaurantName || 'Dine360 POS'}
          </span>

          {licenseInfo?.restaurantId && (
            <span className="text-[11px] font-mono bg-slate-800 text-amber-400 px-2 py-0.5 rounded border border-slate-700">
              ID: {licenseInfo.restaurantId}
            </span>
          )}
        </div>

        <div className="flex items-center gap-3">
          {licenseInfo?.planStatus === 'trial' ? (
            <div className="flex items-center gap-2">
              <span className="text-[11px] font-semibold text-amber-400 bg-amber-950/60 px-2 py-0.5 rounded border border-amber-800/60">
                ✨ 7-Day Free Trial ({licenseInfo.daysRemaining} {licenseInfo.daysRemaining === 1 ? 'day' : 'days'} left)
              </span>
              <button
                type="button"
                onClick={() => { if (isManagerUser(currentUser)) setShowPaymentModal(true); }}
                className={`px-2.5 py-0.5 bg-gradient-to-r from-amber-500 to-orange-500 hover:from-amber-600 hover:to-orange-600 text-slate-950 font-black rounded text-[11px] uppercase cursor-pointer ${isManagerUser(currentUser) ? '' : 'hidden'}`}
              >
                Upgrade Plan
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <span className="text-[11px] font-semibold text-emerald-400 bg-emerald-950/60 px-2 py-0.5 rounded border border-emerald-800/60">
                👑 Active Subscription ({licenseInfo?.daysRemaining || 30} days left)
              </span>
              <button
                type="button"
                onClick={() => { if (isManagerUser(currentUser)) setShowPaymentModal(true); }}
                className={`px-2 py-0.5 bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold rounded text-[11px] cursor-pointer ${isManagerUser(currentUser) ? '' : 'hidden'}`}
              >
                Extend
              </button>
            </div>
          )}
        </div>
      </div>

      <div className="flex-1">
        {activeScreen === 'pos' && (
          <POS 
            onNavigate={handleNavigate} 
            currentUser={currentUser} 
            licenseInfo={licenseInfo}
            onLicenseRefresh={checkLicenseAndSecurity}
            activeTicketId={activeTicketId}
            setActiveTicketId={setActiveTicketId}
            restaurantId={licenseInfo?.restaurantId || localStorage.getItem('dine360_restaurant_id') || ''}
            restaurantName={licenseInfo?.restaurantName || localStorage.getItem('dine360_restaurant_name') || 'Dine360 POS'}
            restaurantAddress={[licenseInfo?.branch || localStorage.getItem('dine360_branch'), licenseInfo?.location || localStorage.getItem('dine360_location')].filter(Boolean).join(', ')}
            restaurantPhone={licenseInfo?.phone || localStorage.getItem('dine360_phone') || ''}
          />
        )}
        {activeScreen === 'dashboard' && (
          <AdminDashboard 
            onNavigate={handleNavigate} 
            currentUser={currentUser} 
            restaurantId={licenseInfo?.restaurantId || localStorage.getItem('dine360_restaurant_id') || ''}
          />
        )}
        {activeScreen === 'inventory' && (
          <InventoryManager 
            onNavigate={handleNavigate} 
            currentUser={currentUser} 
            restaurantId={licenseInfo?.restaurantId || localStorage.getItem('dine360_restaurant_id') || ''}
          />
        )}
        {activeScreen === 'tables' && (
          <TableManager 
            restaurantId={licenseInfo?.restaurantId || localStorage.getItem('dine360_restaurant_id') || ''} 
            onNavigate={handleNavigate}
          />
        )}
        {activeScreen === 'registration' && (
          <Registration 
            onRegistered={() => checkLicenseAndSecurity()} 
            onNavigate={handleNavigate} 
          />
        )}
      </div>
    </div>
  );
}