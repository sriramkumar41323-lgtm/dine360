import { useState, useEffect, useCallback } from 'react';
import {
    DEFAULT_PROFILE_SETTINGS,
    DEFAULT_PRINTER_SETTINGS,
    saveProfileSettings,
    savePrinterSettings
} from '../utils/restaurantSettings';
import { logAuditEvent, verifyManagerApproval } from '../utils/authService';

const ipcRenderer = typeof window !== 'undefined' && window.require ? window.require('electron').ipcRenderer : null;

// Renderer PIN lockout: 5 failures -> 30s. sessionStorage so closing the modal
// does not reset it; main process must still enforce its own lockout (see report).
const PIN_MAX_FAILS = 5;
const PIN_LOCKOUT_MS = 30000;
function readPinLock(key) {
    try { return JSON.parse(sessionStorage.getItem(key) || 'null') || { fails: 0, lockedUntil: 0 }; }
    catch { return { fails: 0, lockedUntil: 0 }; }
}
function writePinLock(key, val) {
    try { sessionStorage.setItem(key, JSON.stringify(val)); } catch { }
}
// Strip anything that looks like a PIN/password/OTP from free text before it
// leaves the device in a Help report.
function redactSecrets(text, knownSecrets = []) {
    let out = String(text ?? '');
    knownSecrets.filter(Boolean).forEach(sec => { out = out.split(String(sec)).join('[redacted]'); });
    return out.replace(/\b(pin|password|passwd|otp|passcode)\b\s*[:=#-]?\s*\S+/gi, '$1: [redacted]');
}

async function invokeIpc(channel, method, ...args) {
    if (ipcRenderer?.invoke) return await ipcRenderer.invoke(channel, ...args);
    if (window.electronAPI && typeof window.electronAPI[method] === 'function') {
        return await window.electronAPI[method](...args);
    }
    return null;
}

export default function ThreeDotSettingsModal({
    isOpen,
    initialTab = 'profile',
    onClose,
    currentUser,
    restaurantId,
    licenseInfo,
    profileSettings,
    printerSettings,
    onProfileSaved,
    onPrinterSaved,
    onOpenSubscriptionPayment,
    onStaffLogout,
    onRestaurantLoggedOut,
    hasOpenTables = false,
    lastSyncTime = null,
    lastErrorMsg = ''
}) {
    const isManager = currentUser?.role === 'manager';
    const [activeTab, setActiveTab] = useState(initialTab);
    const [statusBanner, setStatusBanner] = useState(null);

    // 1. Profile state
    const [profileForm, setProfileForm] = useState({ ...DEFAULT_PROFILE_SETTINGS, ...(profileSettings || {}) });
    const [savingProfile, setSavingProfile] = useState(false);

    // 3. Printer state
    const [printerForm, setPrinterForm] = useState({ ...DEFAULT_PRINTER_SETTINGS, ...(printerSettings || {}) });
    const [availablePrinters, setAvailablePrinters] = useState([]);
    const [savingPrinter, setSavingPrinter] = useState(false);

    // 5. Backup / Restore state
    const [backupInfo, setBackupInfo] = useState({ backupDir: '', lastBackupTime: null, autoBackupTime: '03:00', files: [] });
    const [restoreTargetFile, setRestoreTargetFile] = useState(null);
    const [restorePin, setRestorePin] = useState('');
    const [busyBackup, setBusyBackup] = useState(false);

    // 6. Reports Export state
    const todayIst = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    const [reportStart, setReportStart] = useState(todayIst);
    const [reportEnd, setReportEnd] = useState(todayIst);
    const [reportType, setReportType] = useState('day_sales'); // 'day_sales' | 'item_sales' | 'tax_report' | 'payment_breakup'
    const [reportData, setReportData] = useState(null);
    const [loadingReport, setLoadingReport] = useState(false);

    // 7. Subscription payments
    const [paymentHistory, setPaymentHistory] = useState([]);

    // 8. Updates state
    const [appVersion, setAppVersion] = useState('1.2.11');
    const [updateCheckRes, setUpdateCheckRes] = useState(null);
    const [checkingUpdates, setCheckingUpdates] = useState(false);

    // 9. Help / Support
    const [problemDesc, setProblemDesc] = useState('');

    // 11. Restaurant Logout confirm
    const [showDeviceLogoutConfirm, setShowDeviceLogoutConfirm] = useState(false);
    const [deviceLogoutPin, setDeviceLogoutPin] = useState('');
    const [deviceLogoutBusy, setDeviceLogoutBusy] = useState(false);
    const [restoreLock, setRestoreLock] = useState(() => readPinLock('dine360_restore_pin_lock'));
    const [logoutLock, setLogoutLock] = useState(() => readPinLock('dine360_logout_pin_lock'));
    const [lockNow, setLockNow] = useState(Date.now());

    const flash = (text, isError = false) => {
        setStatusBanner({ text, isError });
        setTimeout(() => setStatusBanner(null), 4000);
    };

    const restoreLockSecs = Math.max(0, Math.ceil((restoreLock.lockedUntil - lockNow) / 1000));
    const logoutLockSecs = Math.max(0, Math.ceil((logoutLock.lockedUntil - lockNow) / 1000));
    useEffect(() => {
        if (restoreLockSecs <= 0 && logoutLockSecs <= 0) return;
        const t = setInterval(() => setLockNow(Date.now()), 500);
        return () => clearInterval(t);
    }, [restoreLockSecs, logoutLockSecs]);

    // Returns true if this failure triggered the lockout.
    const recordPinFailure = (key, setter) => {
        const cur = readPinLock(key);
        const fails = (cur.fails || 0) + 1;
        const next = fails >= PIN_MAX_FAILS
            ? { fails: 0, lockedUntil: Date.now() + PIN_LOCKOUT_MS }
            : { fails, lockedUntil: 0 };
        writePinLock(key, next); setter(next); setLockNow(Date.now());
        return fails >= PIN_MAX_FAILS;
    };
    const clearPinLock = (key, setter) => {
        const next = { fails: 0, lockedUntil: 0 };
        writePinLock(key, next); setter(next);
    };

    const loadPrinters = useCallback(async () => {
        try {
            const list = await invokeIpc('get-printers', 'getPrinters');
            if (Array.isArray(list)) setAvailablePrinters(list);
        } catch { }
    }, []);

    const loadBackupDetails = useCallback(async () => {
        try {
            const res = await invokeIpc('get-backup-info', 'getBackupInfo');
            if (res?.success) {
                let localTime = null;
                try { localTime = localStorage.getItem('dine360_auto_backup_time'); } catch { }
                setBackupInfo({ ...res, autoBackupTime: res.autoBackupTime || localTime || '03:00' });
            }
        } catch { }
    }, []);

    const loadReport = useCallback(async (s = reportStart, e = reportEnd) => {
        setLoadingReport(true);
        try {
            const res = await invokeIpc('get-sales-report', 'getSalesReport', { startDate: s, endDate: e });
            if (res?.success) {
                setReportData(res.report);
            } else {
                setReportData(null);
            }
        } finally {
            setLoadingReport(false);
        }
    }, [reportStart, reportEnd]);

    const loadSubscriptionData = useCallback(async () => {
        try {
            const res = await invokeIpc('get-subscription-payments', 'getSubscriptionPayments');
            if (res?.success) setPaymentHistory(res.payments || []);
        } catch { }
    }, []);

    useEffect(() => {
        if (!isOpen) return;
        const safeTab = (!isManager && ['profile', 'backup', 'reports', 'subscription', 'updates'].includes(initialTab))
            ? 'printer'
            : initialTab;
        setActiveTab(safeTab);
        setProfileForm({ ...DEFAULT_PROFILE_SETTINGS, ...(profileSettings || {}) });
        let localPrinter = {};
        try { localPrinter = JSON.parse(localStorage.getItem('dine360_printer_settings') || '{}'); } catch { }
        setPrinterForm({ ...DEFAULT_PRINTER_SETTINGS, ...localPrinter, ...(printerSettings || {}) });
        setRestoreTargetFile(null);
        setRestorePin('');
        setShowDeviceLogoutConfirm(false);
        setDeviceLogoutPin('');

        invokeIpc('get-app-version', 'getAppVersion').then(res => {
            if (res?.version) setAppVersion(res.version);
        });
        loadPrinters();
        loadBackupDetails();
        if (isManager) {
            loadSubscriptionData();
            loadReport();
        }
    }, [isOpen, initialTab, isManager, profileSettings, printerSettings, loadPrinters, loadBackupDetails, loadSubscriptionData, loadReport]);

    if (!isOpen) return null;

    const tabs = [
        ...(isManager ? [{ id: 'profile', icon: '🏪', label: 'Restaurant Profile' }] : []),
        { id: 'printer', icon: '🖨️', label: 'Printer Settings' },
        ...(isManager ? [{ id: 'backup', icon: '💾', label: 'Backup / Restore' }] : []),
        ...(isManager ? [
            { id: 'reports', icon: '📊', label: 'Reports Export' },
            { id: 'subscription', icon: '👑', label: 'Subscription / Plan' },
            { id: 'updates', icon: '🔄', label: 'Check Updates' }
        ] : []),
        { id: 'help', icon: '🆘', label: 'Help / Support' },
        { id: 'logout', icon: '🚪', label: 'Logout' }
    ];

    const handleLogoUpload = (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = () => {
            setProfileForm(prev => ({ ...prev, logoDataUrl: String(reader.result || '') }));
        };
        reader.readAsDataURL(file);
    };

    const handleSaveProfile = async (e) => {
        e.preventDefault();
        if (!isManager) return;
        setSavingProfile(true);
        try {
            const saved = await saveProfileSettings(restaurantId, profileForm);
            await logAuditEvent({
                staff_id: currentUser?.user_id,
                staff_name: currentUser?.name || 'Manager',
                staff_role: 'manager',
                action: 'profile_updated',
                details: `Updated profile: ${saved.restaurantName} (${saved.branch}) | Hours: ${saved.openingTime}-${saved.closingTime}`
            });
            if (onProfileSaved) onProfileSaved(saved);
            flash('Restaurant profile saved & synced across bill, website & QR!');
        } catch (err) {
            flash(err.message || 'Failed to save profile', true);
        } finally {
            setSavingProfile(false);
        }
    };

    const handleSavePrinter = async (e) => {
        e.preventDefault();
        if (!isManager) return;
        setSavingPrinter(true);
        try {
            const saved = await savePrinterSettings(restaurantId, printerForm);
            // Renderer persistence mirror (autoPrintKot / cashDrawerEnabled included)
            try { localStorage.setItem('dine360_printer_settings', JSON.stringify(saved)); } catch { }
            // Wire toggles to desktop main process if it exposes a handler;
            // harmless no-op / caught rejection if the handler is a stub/absent.
            try {
                await invokeIpc('save-printer-settings', 'savePrinterSettings', {
                    ...saved,
                    autoPrintKot: Boolean(saved.autoPrintKot),
                    cashDrawerEnabled: Boolean(saved.cashDrawerEnabled)
                });
            } catch { /* main-process handler not present yet - see manual steps */ }
            await logAuditEvent({
                staff_id: currentUser?.user_id,
                staff_name: currentUser?.name || 'Manager',
                staff_role: 'manager',
                action: 'printer_updated',
                details: `Bill: ${saved.billPrinter || 'Default'} | KOT: ${saved.kotPrinter || 'Default'} | ${saved.paperSize} x${saved.copies} | autoPrintKot=${Boolean(saved.autoPrintKot)} | cashDrawer=${Boolean(saved.cashDrawerEnabled)}`
            });
            if (onPrinterSaved) onPrinterSaved(saved);
            flash('Printer settings saved!');
        } finally {
            setSavingPrinter(false);
        }
    };

    const handleTestPrint = async (targetType) => {
        const pName = targetType === 'kot' ? printerForm.kotPrinter : printerForm.billPrinter;
        const res = await invokeIpc('test-print', 'testPrint', {
            printerName: pName,
            paperSize: printerForm.paperSize,
            label: targetType === 'kot' ? 'Kitchen KOT Printer Test' : 'Bill Printer Test'
        });
        if (res?.success) {
            flash(`Test print sent to ${pName || 'System Default Printer'}!`);
        } else {
            flash(res?.error || 'Test print failed or cancelled.', true);
        }
    };

    const handleTestCashDrawer = async () => {
        if (!isManager) return;
        try {
            const res = await invokeIpc('open-cash-drawer', 'openCashDrawer', {
                printerName: printerForm.billPrinter || '',
                cashDrawerEnabled: Boolean(printerForm.cashDrawerEnabled)
            });
            if (res?.success) flash('Cash drawer open signal sent to bill printer.');
            else flash(res?.error || 'Cash drawer: no desktop handler yet (stub) - toggle is saved, main-process wiring pending.', true);
        } catch {
            flash('Cash drawer: no desktop handler yet (stub) - toggle is saved, main-process wiring pending.', true);
        }
    };

    const handleBackupNow = async () => {
        if (!isManager) { flash('Only a Manager can run a backup.', true); return; }
        setBusyBackup(true);
        try {
            const res = await invokeIpc('trigger-manual-backup', 'triggerManualBackup', {
                backupDir: backupInfo.backupDir || '',
                autoBackupTime: backupInfo.autoBackupTime || '03:00'
            });
            if (res?.success) {
                flash(`Backup created: ${res.fileName}`);
                await loadBackupDetails();
            } else {
                flash(res?.error || 'Backup failed (desktop mode only).', true);
            }
        } finally {
            setBusyBackup(false);
        }
    };

    const handleSelectBackupFolder = async () => {
        if (!isManager) return;
        const res = await invokeIpc('select-backup-folder', 'selectBackupFolder', {
            backupDir: backupInfo.backupDir || '',
            autoBackupTime: backupInfo.autoBackupTime || '03:00'
        });
        if (res?.success) {
            flash(`Backup folder updated to: ${res.backupDir}`);
            loadBackupDetails();
        }
    };

    const handleSaveAutoBackupTime = async (timeVal) => {
        if (!isManager || !timeVal) return;
        setBackupInfo(prev => ({ ...prev, autoBackupTime: timeVal }));
        try { localStorage.setItem('dine360_auto_backup_time', timeVal); } catch { }
        try {
            // 3rd arg carries folder+time for a main-process scheduler; older
            // save-setting handlers simply ignore the extra argument.
            const res = await invokeIpc('save-setting', 'saveSetting', 'auto_backup_time', timeVal, {
                autoBackupTime: timeVal,
                backupDir: backupInfo.backupDir || ''
            });
            flash(res === null
                ? `Auto backup time ${timeVal} saved on this device (desktop scheduler pending).`
                : `Auto backup schedule updated to ${timeVal}`);
        } catch {
            flash(`Auto backup time ${timeVal} saved on this device (desktop scheduler pending).`);
        }
    };

    const handleRestoreBackup = async (e) => {
        e.preventDefault();
        if (!isManager || !restoreTargetFile) return;
        if (restoreLockSecs > 0) { flash(`Too many wrong PINs. Try again in ${restoreLockSecs}s.`, true); return; }
        setBusyBackup(true);
        try {
            const res = await invokeIpc('restore-backup', 'restoreBackup', {
                fileName: restoreTargetFile,
                managerPin: restorePin,
                initiatedBy: currentUser
            });
            if (res?.success) {
                clearPinLock('dine360_restore_pin_lock', setRestoreLock);
                setRestorePin('');
                flash(`Restored ${restoreTargetFile}! Safety backup (${res.safetyBackup}) saved. Reloading...`);
                setTimeout(() => window.location.reload(), 1200);
            } else {
                setRestorePin('');
                const locked = recordPinFailure('dine360_restore_pin_lock', setRestoreLock);
                flash(locked
                    ? 'Too many wrong PINs. Restore locked for 30 seconds.'
                    : (res?.error || 'Restore failed.'), true);
            }
        } finally {
            setBusyBackup(false);
        }
    };

    const handleExportCsv = () => {
        if (!reportData) return;
        let headers = [];
        let rows = [];

        if (reportType === 'day_sales') {
            headers = ['Ticket #', 'Order Type', 'Table', 'Subtotal', 'Discount', 'Tax', 'Service Charge', 'Round-Off', 'Grand Total', 'Payment Method', 'Date'];
            rows = (reportData.tickets || []).map(t => [
                t.ticket_id, t.order_type, t.table_number || '', t.subtotal, t.discount || 0, t.tax, t.service_charge || 0, t.round_off || 0, t.grand_total, t.payment_method, t.created_at
            ]);
        } else if (reportType === 'item_sales') {
            headers = ['Item Name', 'Category', 'Quantity Sold', 'Total Sales'];
            rows = (reportData.itemSales || []).map(i => [i.name, i.category, i.total_qty, i.total_sales]);
        } else if (reportType === 'tax_report') {
            headers = ['GST Slab', 'Bills Count', 'Taxable Value', 'Total GST', 'Grand Total'];
            rows = (reportData.taxBreakdown || []).map(tx => [tx.slab, tx.bills, tx.taxable.toFixed(2), tx.tax.toFixed(2), tx.total.toFixed(2)]);
        } else {
            const pb = reportData.paymentBreakup || {};
            headers = ['Payment Mode', 'Amount'];
            rows = [
                ['Cash', (pb.cash || 0).toFixed(2)],
                ['UPI', (pb.upi || 0).toFixed(2)],
                ['Card', (pb.card || 0).toFixed(2)],
                ['Other', (pb.other || 0).toFixed(2)],
                ['Grand Total', (reportData.summary?.total_revenue || 0).toFixed(2)]
            ];
        }

        const escapeCsv = (val) => `"${String(val ?? '').replace(/"/g, '""')}"`;
        const csvContent = [headers.map(escapeCsv).join(','), ...rows.map(r => r.map(escapeCsv).join(','))].join('\n');
        const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `dine360_${reportType}_${reportStart}_to_${reportEnd}.csv`;
        a.click();
        URL.revokeObjectURL(url);
        flash('CSV report exported!');
    };

    const handleCheckUpdates = async () => {
        setCheckingUpdates(true);
        try {
            const res = await invokeIpc('check-for-updates', 'checkForUpdates');
            setUpdateCheckRes(res || { status: 'error', error: 'Update check unavailable in browser mode.' });
        } finally {
            setCheckingUpdates(false);
        }
    };

    const handleInstallUpdate = async () => {
        if (!isManager) return;
        if (hasOpenTables && !window.confirm('Warning: Open tables/orders exist! Installing an update will restart the POS. Continue after automatic backup?')) {
            return;
        }
        const prep = await invokeIpc('prepare-update-restart', 'prepareUpdateRestart');
        if (prep?.safetyBackup) {
            flash(`Safety backup created (${prep.safetyBackup}). Restarting...`);
        }
        if (ipcRenderer?.send) ipcRenderer.send('restart-and-install-update');
        else window.electronAPI?.restartAndInstallUpdate?.();
    };

    const handleCopyProblemReport = () => {
        const reportText = [
            `Dine360 Problem Report`,
            `App Version: v${appVersion}`,
            `Restaurant ID: ${restaurantId || 'N/A'}`,
            `Restaurant Name: ${profileForm.restaurantName}`,
            `Staff: ${currentUser?.name || 'Staff'} (${currentUser?.role || 'unknown'})`,
            `Time (IST): ${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}`,
            `Last Error: ${redactSecrets(lastErrorMsg || 'None recorded', [restorePin, deviceLogoutPin])}`,
            `Issue Description: ${redactSecrets(problemDesc.trim() || '(No description entered)', [restorePin, deviceLogoutPin])}`
        ].join('\n');

        navigator.clipboard?.writeText(reportText).catch(() => { });
        const waUrl = `https://wa.me/919381155192?text=${encodeURIComponent(reportText)}`;
        window.open(waUrl, '_blank');
        flash('Problem report copied & opened in WhatsApp (no PINs or passwords attached).');
    };

    const handleDeviceLogout = async (e) => {
        e.preventDefault();
        if (!isManager) return;
        if (logoutLockSecs > 0) { flash(`Too many wrong PINs. Try again in ${logoutLockSecs}s.`, true); return; }
        setDeviceLogoutBusy(true);
        try {
            const auth = await verifyManagerApproval(deviceLogoutPin);
            if (!auth?.success) {
                setDeviceLogoutPin('');
                const locked = recordPinFailure('dine360_logout_pin_lock', setLogoutLock);
                flash(locked ? 'Too many wrong PINs. Locked for 30 seconds.' : (auth?.error || 'Invalid Manager PIN.'), true);
                return;
            }
            clearPinLock('dine360_logout_pin_lock', setLogoutLock);
            setDeviceLogoutPin('');
            await logAuditEvent({
                staff_id: auth.manager.user_id,
                staff_name: auth.manager.name,
                staff_role: 'manager',
                action: 'restaurant_logout',
                details: `Removed restaurant ${restaurantId} from device`
            });
            await invokeIpc('reset-registration', 'resetRegistration');
            if (onRestaurantLoggedOut) onRestaurantLoggedOut();
        } finally {
            setDeviceLogoutBusy(false);
        }
    };

    return (
        <div className="fixed inset-0 z-50 bg-black/65 backdrop-blur-xs flex items-center justify-center p-4">
            <div className="bg-white rounded-2xl shadow-2xl border border-gray-200 w-full max-w-4xl h-[86vh] flex flex-col overflow-hidden text-gray-900">
                {/* Header */}
                <div className="px-5 py-4 bg-slate-900 text-white flex items-center justify-between shrink-0">
                    <div>
                        <h2 className="text-base font-black flex items-center gap-2">
                            <span>⋮</span> Dine360 Settings & Tools
                        </h2>
                        <p className="text-[11px] text-slate-400">
                            {profileForm.restaurantName} • {restaurantId || 'Local Terminal'} • {currentUser?.name} ({currentUser?.role})
                        </p>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        className="w-8 h-8 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white font-bold cursor-pointer"
                    >
                        ✕
                    </button>
                </div>

                {/* Body */}
                <div className="flex flex-1 min-h-0">
                    {/* Left Nav */}
                    <div className="w-56 border-r border-gray-200 bg-gray-50 p-3 space-y-1 overflow-y-auto shrink-0">
                        {tabs.map(t => (
                            <button
                                key={t.id}
                                type="button"
                                onClick={() => setActiveTab(t.id)}
                                className={`w-full flex items-center gap-2.5 px-3 py-2.5 rounded-xl text-xs font-bold text-left transition-all cursor-pointer ${
                                    activeTab === t.id
                                        ? 'bg-orange-500 text-white shadow-xs'
                                        : 'text-gray-700 hover:bg-gray-200/70'
                                }`}
                            >
                                <span>{t.icon}</span>
                                <span>{t.label}</span>
                            </button>
                        ))}
                    </div>

                    {/* Right Panel */}
                    <div className="flex-1 overflow-y-auto p-6 space-y-4">
                        {statusBanner && (
                            <div className={`px-4 py-2.5 rounded-xl text-xs font-bold border ${
                                statusBanner.isError
                                    ? 'bg-rose-50 text-rose-700 border-rose-200'
                                    : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                            }`}>
                                {statusBanner.text}
                            </div>
                        )}

                        {/* 1. RESTAURANT PROFILE */}
                        {activeTab === 'profile' && isManager && (
                            <form onSubmit={handleSaveProfile} className="space-y-4">
                                <h3 className="text-base font-black text-gray-900">🏪 Restaurant Profile & Hours</h3>
                                <p className="text-xs text-gray-500">
                                    Changes here automatically update printed bills, table QR pages, and your customer website.
                                </p>

                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                    <div>
                                        <label className="block text-xs font-bold text-gray-700 mb-1">Restaurant Name*</label>
                                        <input type="text" required value={profileForm.restaurantName} onChange={e => setProfileForm(p => ({ ...p, restaurantName: e.target.value }))} className="w-full border border-gray-300 rounded-xl px-3 py-2 text-sm font-semibold" />
                                    </div>
                                    <div>
                                        <label className="block text-xs font-bold text-gray-700 mb-1">Branch</label>
                                        <input type="text" value={profileForm.branch} onChange={e => setProfileForm(p => ({ ...p, branch: e.target.value }))} className="w-full border border-gray-300 rounded-xl px-3 py-2 text-sm" />
                                    </div>
                                    <div className="sm:col-span-2">
                                        <label className="block text-xs font-bold text-gray-700 mb-1">Full Address</label>
                                        <input type="text" value={profileForm.address} onChange={e => setProfileForm(p => ({ ...p, address: e.target.value }))} placeholder="Street, Area, City" className="w-full border border-gray-300 rounded-xl px-3 py-2 text-sm" />
                                    </div>
                                    <div>
                                        <label className="block text-xs font-bold text-gray-700 mb-1">Phone</label>
                                        <input type="tel" value={profileForm.phone} onChange={e => setProfileForm(p => ({ ...p, phone: e.target.value }))} className="w-full border border-gray-300 rounded-xl px-3 py-2 text-sm" />
                                    </div>
                                    <div>
                                        <label className="block text-xs font-bold text-gray-700 mb-1">Currency Symbol</label>
                                        <select value={profileForm.currency} onChange={e => setProfileForm(p => ({ ...p, currency: e.target.value }))} className="w-full border border-gray-300 rounded-xl px-3 py-2 text-sm font-bold">
                                            <option value="₹">₹ (INR)</option>
                                            <option value="$">$ (USD)</option>
                                            <option value="AED">AED</option>
                                        </select>
                                    </div>
                                    <div>
                                        <label className="block text-xs font-bold text-gray-700 mb-1">GSTIN (Optional)</label>
                                        <input type="text" value={profileForm.gstin} onChange={e => setProfileForm(p => ({ ...p, gstin: e.target.value.toUpperCase() }))} placeholder="e.g. 37AAAAA0000A1Z5" className="w-full border border-gray-300 rounded-xl px-3 py-2 text-sm font-mono" />
                                    </div>
                                    <div>
                                        <label className="block text-xs font-bold text-gray-700 mb-1">FSSAI Number (Optional)</label>
                                        <input type="text" value={profileForm.fssai} onChange={e => setProfileForm(p => ({ ...p, fssai: e.target.value }))} placeholder="14-digit FSSAI Lic No" className="w-full border border-gray-300 rounded-xl px-3 py-2 text-sm font-mono" />
                                    </div>
                                    <div>
                                        <label className="block text-xs font-bold text-gray-700 mb-1">Opening Time (Website & Takeaway)</label>
                                        <input type="time" value={profileForm.openingTime} onChange={e => setProfileForm(p => ({ ...p, openingTime: e.target.value }))} className="w-full border border-gray-300 rounded-xl px-3 py-2 text-sm font-bold" />
                                    </div>
                                    <div>
                                        <label className="block text-xs font-bold text-gray-700 mb-1">Closing Time</label>
                                        <input type="time" value={profileForm.closingTime} onChange={e => setProfileForm(p => ({ ...p, closingTime: e.target.value }))} className="w-full border border-gray-300 rounded-xl px-3 py-2 text-sm font-bold" />
                                    </div>
                                    <div>
                                        <label className="block text-xs font-bold text-gray-700 mb-1">Weekly Holiday</label>
                                        <select value={profileForm.weeklyHoliday} onChange={e => setProfileForm(p => ({ ...p, weeklyHoliday: e.target.value }))} className="w-full border border-gray-300 rounded-xl px-3 py-2 text-sm font-semibold">
                                            {['None', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'].map(d => (
                                                <option key={d} value={d}>{d === 'None' ? 'Open All Days' : d}</option>
                                            ))}
                                        </select>
                                    </div>
                                    <div>
                                        <label className="block text-xs font-bold text-gray-700 mb-1">Logo Upload (Bill & Website)</label>
                                        <input type="file" accept="image/*" onChange={handleLogoUpload} className="w-full text-xs text-gray-600 border border-gray-300 rounded-xl px-3 py-1.5" />
                                    </div>
                                    <div className="sm:col-span-2">
                                        <label className="block text-xs font-bold text-gray-700 mb-1">Bill Footer Message</label>
                                        <input type="text" value={profileForm.billFooter} onChange={e => setProfileForm(p => ({ ...p, billFooter: e.target.value }))} className="w-full border border-gray-300 rounded-xl px-3 py-2 text-sm" />
                                    </div>
                                </div>

                                <button type="submit" disabled={savingProfile} className="px-6 py-2.5 bg-orange-500 hover:bg-orange-600 text-white font-black text-xs uppercase rounded-xl cursor-pointer shadow-sm">
                                    {savingProfile ? 'Saving & Syncing...' : 'Save Restaurant Profile'}
                                </button>
                            </form>
                        )}

                        {/* 3. PRINTER SETTINGS */}
                        {activeTab === 'printer' && (
                            <form onSubmit={handleSavePrinter} className="space-y-4">
                                <div className="flex items-center justify-between">
                                    <div>
                                        <h3 className="text-base font-black text-gray-900">🖨️ Printer Settings</h3>
                                        <p className="text-xs text-gray-500">
                                            {isManager ? 'Configure Bill & Kitchen KOT printer routing.' : 'View connected printers & run Test Print.'}
                                        </p>
                                    </div>
                                    <button type="button" onClick={loadPrinters} className="px-3 py-1.5 bg-gray-100 hover:bg-gray-200 rounded-lg text-xs font-bold cursor-pointer">
                                        🔄 Detect Printers
                                    </button>
                                </div>

                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                    <div>
                                        <label className="block text-xs font-bold text-gray-700 mb-1">Bill Printer</label>
                                        <select disabled={!isManager} value={printerForm.billPrinter} onChange={e => setPrinterForm(p => ({ ...p, billPrinter: e.target.value }))} className="w-full border border-gray-300 rounded-xl px-3 py-2 text-sm disabled:bg-gray-100">
                                            <option value="">System Default Printer</option>
                                            {availablePrinters.map(pr => (
                                                <option key={pr.name} value={pr.name}>{pr.displayName || pr.name}</option>
                                            ))}
                                        </select>
                                    </div>
                                    <div>
                                        <label className="block text-xs font-bold text-gray-700 mb-1">Kitchen / KOT Printer</label>
                                        <select disabled={!isManager} value={printerForm.kotPrinter} onChange={e => setPrinterForm(p => ({ ...p, kotPrinter: e.target.value }))} className="w-full border border-gray-300 rounded-xl px-3 py-2 text-sm disabled:bg-gray-100">
                                            <option value="">System Default Printer</option>
                                            {availablePrinters.map(pr => (
                                                <option key={pr.name} value={pr.name}>{pr.displayName || pr.name}</option>
                                            ))}
                                        </select>
                                    </div>
                                    <div>
                                        <label className="block text-xs font-bold text-gray-700 mb-1">Paper Size</label>
                                        <select disabled={!isManager} value={printerForm.paperSize} onChange={e => setPrinterForm(p => ({ ...p, paperSize: e.target.value }))} className="w-full border border-gray-300 rounded-xl px-3 py-2 text-sm font-bold disabled:bg-gray-100">
                                            <option value="80mm">80mm Thermal Roll</option>
                                            <option value="58mm">58mm Mini Thermal Roll</option>
                                        </select>
                                    </div>
                                    <div>
                                        <label className="block text-xs font-bold text-gray-700 mb-1">Bill Copies</label>
                                        <input disabled={!isManager} type="number" min="1" max="5" value={printerForm.copies} onChange={e => setPrinterForm(p => ({ ...p, copies: Number(e.target.value) }))} className="w-full border border-gray-300 rounded-xl px-3 py-2 text-sm font-bold disabled:bg-gray-100" />
                                    </div>
                                </div>

                                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                                    {[
                                        { key: 'autoPrintBill', label: 'Auto-Print Bill on Settle' },
                                        { key: 'autoPrintKot', label: 'Auto-Print KOT' },
                                        { key: 'cashDrawerEnabled', label: 'Open Cash Drawer (Cash)' }
                                    ].map(opt => (
                                        <label key={opt.key} className="flex items-center justify-between p-3 rounded-xl bg-gray-50 border border-gray-200 text-xs font-bold cursor-pointer">
                                            <span>{opt.label}</span>
                                            <input disabled={!isManager} type="checkbox" checked={Boolean(printerForm[opt.key])} onChange={e => setPrinterForm(p => ({ ...p, [opt.key]: e.target.checked }))} className="w-4 h-4 accent-orange-500" />
                                        </label>
                                    ))}
                                </div>

                                <div className="flex flex-wrap gap-2 pt-2">
                                    {isManager && (
                                        <button type="submit" disabled={savingPrinter} className="px-5 py-2.5 bg-orange-500 hover:bg-orange-600 text-white font-black text-xs uppercase rounded-xl cursor-pointer">
                                            {savingPrinter ? 'Saving...' : 'Save Printer Settings'}
                                        </button>
                                    )}
                                    <button type="button" onClick={() => handleTestPrint('bill')} className="px-4 py-2.5 bg-slate-900 hover:bg-black text-white font-bold text-xs rounded-xl cursor-pointer">
                                        🖨️ Test Print Bill
                                    </button>
                                    <button type="button" onClick={() => handleTestPrint('kot')} className="px-4 py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-800 border border-slate-300 font-bold text-xs rounded-xl cursor-pointer">
                                        🍳 Test Print KOT
                                    </button>
                                    {isManager && (
                                        <button type="button" onClick={handleTestCashDrawer} className="px-4 py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-800 border border-slate-300 font-bold text-xs rounded-xl cursor-pointer">
                                            💵 Test Cash Drawer
                                        </button>
                                    )}
                                </div>
                                <p className="text-[11px] text-gray-400">
                                    Auto-Print KOT and Cash Drawer toggles are saved with printer settings. Cash drawer opening needs the desktop (main-process) handler; until then Test Cash Drawer reports it as a stub.
                                </p>
                            </form>
                        )}

                        {/* 5. BACKUP / RESTORE */}
                        {activeTab === 'backup' && isManager && (
                            <div className="space-y-4">
                                <h3 className="text-base font-black text-gray-900">💾 Backup & Restore (SQLite Truth)</h3>
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                                    <div className="p-3.5 rounded-xl bg-gray-50 border border-gray-200">
                                        <span className="text-gray-500 font-semibold block">Last Local Backup</span>
                                        <strong className="text-sm text-gray-900">
                                            {backupInfo.lastBackupTime
                                                ? new Date(backupInfo.lastBackupTime).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })
                                                : 'Not yet backed up'}
                                        </strong>
                                    </div>
                                    <div className="p-3.5 rounded-xl bg-gray-50 border border-gray-200">
                                        <span className="text-gray-500 font-semibold block">Last Cloud Sync</span>
                                        <strong className="text-sm text-emerald-700">
                                            {lastSyncTime
                                                ? new Date(lastSyncTime).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })
                                                : 'Live Realtime Active'}
                                        </strong>
                                    </div>
                                </div>

                                <div className="p-3.5 rounded-xl bg-gray-50 border border-gray-200 flex flex-wrap items-center justify-between gap-2 text-xs">
                                    <div className="min-w-0 flex-1">
                                        <span className="text-gray-500 font-semibold block">Backup Folder</span>
                                        <span className="font-mono text-gray-800 break-all">{backupInfo.backupDir || 'Default AppData/backups'}</span>
                                    </div>
                                    {isManager && (
                                        <button type="button" onClick={handleSelectBackupFolder} className="px-3 py-1.5 bg-white border border-gray-300 hover:bg-gray-100 rounded-lg font-bold cursor-pointer">
                                            📁 Select Folder
                                        </button>
                                    )}
                                </div>

                                <div className="flex flex-wrap items-center gap-3">
                                    <button type="button" disabled={busyBackup} onClick={handleBackupNow} className="px-5 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white font-black text-xs uppercase rounded-xl cursor-pointer shadow-sm">
                                        {busyBackup ? 'Backing up...' : '💾 Backup Now'}
                                    </button>
                                    {isManager && (
                                        <div className="flex items-center gap-2 text-xs">
                                            <span className="font-bold text-gray-600">Auto Backup Time:</span>
                                            <input type="time" value={backupInfo.autoBackupTime || '03:00'} onChange={e => handleSaveAutoBackupTime(e.target.value)} className="border border-gray-300 rounded-lg px-2 py-1 font-bold" />
                                        </div>
                                    )}
                                </div>

                                {isManager && (
                                    <div className="pt-2 border-t border-gray-200 space-y-2">
                                        <h4 className="text-xs font-black uppercase text-gray-700">Available Backups (Manager Restore)</h4>
                                        {(!backupInfo.files || backupInfo.files.length === 0) ? (
                                            <p className="text-xs text-gray-400">No backup snapshots found yet. Click Backup Now above.</p>
                                        ) : (
                                            <div className="space-y-1.5 max-h-48 overflow-y-auto">
                                                {backupInfo.files.map(f => (
                                                    <div key={f.fileName} className="flex items-center justify-between p-2.5 rounded-xl border border-gray-200 bg-white text-xs">
                                                        <div>
                                                            <div className="font-mono font-bold text-gray-900">{f.fileName}</div>
                                                            <div className="text-[11px] text-gray-400">
                                                                {(f.sizeBytes / 1024).toFixed(1)} KB • {new Date(f.modifiedAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}
                                                            </div>
                                                        </div>
                                                        <button
                                                            type="button"
                                                            onClick={() => { setRestoreTargetFile(f.fileName); setRestorePin(''); }}
                                                            className="px-3 py-1.5 bg-amber-50 hover:bg-amber-100 text-amber-900 border border-amber-300 rounded-lg font-bold cursor-pointer"
                                                        >
                                                            ♻️ Restore
                                                        </button>
                                                    </div>
                                                ))}
                                            </div>
                                        )}

                                        {restoreTargetFile && (
                                            <form onSubmit={handleRestoreBackup} className="p-3.5 rounded-xl bg-amber-50 border border-amber-300 space-y-2">
                                                <p className="text-xs font-bold text-amber-900">
                                                    Restore <span className="font-mono">{restoreTargetFile}</span>? Current DB will be backed up automatically first.
                                                </p>
                                                <div className="flex gap-2">
                                                    <input
                                                        type="password"
                                                        inputMode="numeric"
                                                        maxLength={6}
                                                        value={restorePin}
                                                        onChange={e => setRestorePin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                                                        placeholder="Manager PIN"
                                                        disabled={restoreLockSecs > 0}
                                                        className="border border-amber-400 bg-white rounded-lg px-3 py-1.5 text-xs font-mono tracking-widest disabled:opacity-40"
                                                        required
                                                    />
                                                    <button type="submit" disabled={busyBackup || restoreLockSecs > 0} className="px-4 py-1.5 bg-amber-600 hover:bg-amber-700 disabled:opacity-40 text-white font-bold text-xs rounded-lg cursor-pointer">
                                                        {restoreLockSecs > 0 ? `Locked (${restoreLockSecs}s)` : 'Confirm Restore'}
                                                    </button>
                                                    <button type="button" onClick={() => setRestoreTargetFile(null)} className="px-3 py-1.5 bg-white border border-gray-300 text-xs font-bold rounded-lg cursor-pointer">
                                                        Cancel
                                                    </button>
                                                </div>
                                            </form>
                                        )}
                                    </div>
                                )}
                            </div>
                        )}

                        {/* 6. REPORTS EXPORT */}
                        {activeTab === 'reports' && isManager && (
                            <div className="space-y-4">
                                <h3 className="text-base font-black text-gray-900">📊 Reports & Export (SQLite Tickets)</h3>
                                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                                    <div>
                                        <label className="block text-[11px] font-bold text-gray-600 mb-1">From Date</label>
                                        <input type="date" value={reportStart} onChange={e => setReportStart(e.target.value)} className="w-full border border-gray-300 rounded-xl px-3 py-2 text-xs font-bold" />
                                    </div>
                                    <div>
                                        <label className="block text-[11px] font-bold text-gray-600 mb-1">To Date</label>
                                        <input type="date" value={reportEnd} onChange={e => setReportEnd(e.target.value)} className="w-full border border-gray-300 rounded-xl px-3 py-2 text-xs font-bold" />
                                    </div>
                                    <div>
                                        <label className="block text-[11px] font-bold text-gray-600 mb-1">Report Type</label>
                                        <select value={reportType} onChange={e => setReportType(e.target.value)} className="w-full border border-gray-300 rounded-xl px-3 py-2 text-xs font-bold">
                                            <option value="day_sales">Day Sales Summary</option>
                                            <option value="item_sales">Item Sales Breakdown</option>
                                            <option value="tax_report">Tax (GST) Report</option>
                                            <option value="payment_breakup">Payment Breakup (Cash/UPI/Card)</option>
                                        </select>
                                    </div>
                                </div>

                                <div className="flex flex-wrap gap-2">
                                    <button type="button" onClick={() => loadReport(reportStart, reportEnd)} className="px-4 py-2 bg-slate-900 text-white font-bold text-xs rounded-xl cursor-pointer">
                                        {loadingReport ? 'Loading...' : '🔍 Generate Report'}
                                    </button>
                                    <button type="button" disabled={!reportData} onClick={handleExportCsv} className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white font-bold text-xs rounded-xl cursor-pointer">
                                        📄 Export CSV
                                    </button>
                                    <button type="button" disabled={!reportData} onClick={() => window.print()} className="px-4 py-2 bg-orange-500 hover:bg-orange-600 disabled:opacity-40 text-white font-bold text-xs rounded-xl cursor-pointer">
                                        🖨️ Print / Save PDF
                                    </button>
                                </div>

                                {reportData && (
                                    <div className="space-y-3 pt-2">
                                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                                            <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200">
                                                <span className="text-emerald-700 font-semibold block">Total Revenue</span>
                                                <strong className="text-base font-black text-emerald-950">₹{Number(reportData.summary?.total_revenue || 0).toFixed(2)}</strong>
                                            </div>
                                            <div className="p-3 rounded-xl bg-gray-50 border border-gray-200">
                                                <span className="text-gray-500 font-semibold block">Bills Count</span>
                                                <strong className="text-base font-black text-gray-900">{reportData.summary?.total_orders || 0}</strong>
                                            </div>
                                            <div className="p-3 rounded-xl bg-gray-50 border border-gray-200">
                                                <span className="text-gray-500 font-semibold block">Total GST</span>
                                                <strong className="text-base font-black text-gray-900">₹{Number(reportData.summary?.tax || 0).toFixed(2)}</strong>
                                            </div>
                                            <div className="p-3 rounded-xl bg-gray-50 border border-gray-200">
                                                <span className="text-gray-500 font-semibold block">Discounts</span>
                                                <strong className="text-base font-black text-gray-900">₹{Number(reportData.summary?.discount || 0).toFixed(2)}</strong>
                                            </div>
                                        </div>

                                        {reportType === 'payment_breakup' && (
                                            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                                                <div className="p-3 rounded-xl border border-gray-200">💵 Cash: <strong>₹{(reportData.paymentBreakup?.cash || 0).toFixed(2)}</strong></div>
                                                <div className="p-3 rounded-xl border border-gray-200">📱 UPI: <strong>₹{(reportData.paymentBreakup?.upi || 0).toFixed(2)}</strong></div>
                                                <div className="p-3 rounded-xl border border-gray-200">💳 Card: <strong>₹{(reportData.paymentBreakup?.card || 0).toFixed(2)}</strong></div>
                                                <div className="p-3 rounded-xl border border-gray-200">💼 Other: <strong>₹{(reportData.paymentBreakup?.other || 0).toFixed(2)}</strong></div>
                                            </div>
                                        )}

                                        {reportType === 'tax_report' && (
                                            <div className="border border-gray-200 rounded-xl overflow-hidden text-xs">
                                                <table className="w-full text-left">
                                                    <thead className="bg-gray-100 font-bold text-gray-600">
                                                        <tr><th className="p-2">GST Slab</th><th className="p-2">Bills</th><th className="p-2">Taxable</th><th className="p-2">Tax</th><th className="p-2">Total</th></tr>
                                                    </thead>
                                                    <tbody>
                                                        {(reportData.taxBreakdown || []).map((tx, idx) => (
                                                            <tr key={idx} className="border-t border-gray-100">
                                                                <td className="p-2 font-bold">{tx.slab}</td>
                                                                <td className="p-2">{tx.bills}</td>
                                                                <td className="p-2">₹{tx.taxable.toFixed(2)}</td>
                                                                <td className="p-2">₹{tx.tax.toFixed(2)}</td>
                                                                <td className="p-2 font-bold">₹{tx.total.toFixed(2)}</td>
                                                            </tr>
                                                        ))}
                                                    </tbody>
                                                </table>
                                            </div>
                                        )}

                                        {reportType === 'item_sales' && (
                                            <div className="border border-gray-200 rounded-xl overflow-hidden text-xs max-h-52 overflow-y-auto">
                                                <table className="w-full text-left">
                                                    <thead className="bg-gray-100 font-bold text-gray-600">
                                                        <tr><th className="p-2">Item</th><th className="p-2">Category</th><th className="p-2">Qty</th><th className="p-2">Sales</th></tr>
                                                    </thead>
                                                    <tbody>
                                                        {(reportData.itemSales || []).map((it, idx) => (
                                                            <tr key={idx} className="border-t border-gray-100">
                                                                <td className="p-2 font-bold">{it.name}</td>
                                                                <td className="p-2">{it.category}</td>
                                                                <td className="p-2">{it.total_qty}</td>
                                                                <td className="p-2 font-bold">₹{Number(it.total_sales || 0).toFixed(2)}</td>
                                                            </tr>
                                                        ))}
                                                    </tbody>
                                                </table>
                                            </div>
                                        )}

                                        {reportType === 'day_sales' && (
                                            <div className="border border-gray-200 rounded-xl overflow-hidden text-xs max-h-52 overflow-y-auto">
                                                <table className="w-full text-left">
                                                    <thead className="bg-gray-100 font-bold text-gray-600">
                                                        <tr><th className="p-2">Ticket</th><th className="p-2">Type</th><th className="p-2">Payment</th><th className="p-2">Tax</th><th className="p-2">Total</th></tr>
                                                    </thead>
                                                    <tbody>
                                                        {(reportData.tickets || []).map(t => (
                                                            <tr key={t.ticket_id} className="border-t border-gray-100">
                                                                <td className="p-2 font-bold">#{t.ticket_id}</td>
                                                                <td className="p-2">{t.order_type}</td>
                                                                <td className="p-2">{t.payment_method}</td>
                                                                <td className="p-2">₹{Number(t.tax || 0).toFixed(2)}</td>
                                                                <td className="p-2 font-bold">₹{Number(t.grand_total || 0).toFixed(2)}</td>
                                                            </tr>
                                                        ))}
                                                    </tbody>
                                                </table>
                                            </div>
                                        )}
                                    </div>
                                )}
                            </div>
                        )}

                        {/* 7. SUBSCRIPTION / PLAN */}
                        {activeTab === 'subscription' && isManager && (
                            <div className="space-y-4">
                                <h3 className="text-base font-black text-gray-900">👑 Subscription & License Plan</h3>
                                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                                    <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-200">
                                        <span className="text-amber-800 font-semibold block">Current Plan</span>
                                        <strong className="text-base font-black uppercase text-amber-950">{licenseInfo?.planStatus || 'Trial'}</strong>
                                    </div>
                                    <div className="p-3.5 rounded-xl bg-emerald-50 border border-emerald-200">
                                        <span className="text-emerald-700 font-semibold block">Days Left</span>
                                        <strong className="text-base font-black text-emerald-950">{licenseInfo?.daysRemaining ?? 7} days</strong>
                                    </div>
                                    <div className="p-3.5 rounded-xl bg-gray-50 border border-gray-200">
                                        <span className="text-gray-500 font-semibold block">Restaurant ID</span>
                                        <strong className="text-sm font-mono font-bold text-gray-900">{restaurantId || 'N/A'}</strong>
                                    </div>
                                </div>

                                <button type="button" onClick={() => { onClose(); onOpenSubscriptionPayment && onOpenSubscriptionPayment(); }} className="px-5 py-2.5 bg-gradient-to-r from-amber-500 to-orange-500 hover:from-amber-600 hover:to-orange-600 text-slate-950 font-black text-xs uppercase rounded-xl cursor-pointer shadow-sm">
                                    👑 Upgrade / Extend Subscription
                                </button>

                                <div className="pt-2 border-t border-gray-200 space-y-2">
                                    <h4 className="text-xs font-black uppercase text-gray-700">Payment History</h4>
                                    {paymentHistory.length === 0 ? (
                                        <p className="text-xs text-gray-400">No subscription payments recorded on this terminal yet.</p>
                                    ) : (
                                        <div className="space-y-1.5 text-xs">
                                            {paymentHistory.map(p => (
                                                <div key={p.id} className="p-2.5 rounded-xl border border-gray-200 flex justify-between items-center">
                                                    <div>
                                                        <strong>{p.plan_name}</strong> ({p.validity_days} days)
                                                        <div className="text-[11px] text-gray-400">{p.transaction_id} • {p.payment_method}</div>
                                                    </div>
                                                    <strong className="text-emerald-700">₹{p.amount}</strong>
                                                </div>
                                            ))}
                                        </div>
                                    )}
                                </div>
                            </div>
                        )}

                        {/* 8. CHECK FOR UPDATES */}
                        {activeTab === 'updates' && isManager && (
                            <div className="space-y-4">
                                <h3 className="text-base font-black text-gray-900">🔄 Software Updates</h3>
                                <div className="p-4 rounded-xl bg-gray-50 border border-gray-200 flex items-center justify-between text-xs">
                                    <div>
                                        <span className="text-gray-500 block">Installed Version</span>
                                        <strong className="text-lg font-black text-gray-900">v{appVersion}</strong>
                                    </div>
                                    <button type="button" disabled={checkingUpdates} onClick={handleCheckUpdates} className="px-4 py-2 bg-slate-900 hover:bg-black text-white font-bold rounded-xl cursor-pointer">
                                        {checkingUpdates ? 'Checking...' : 'Check for Updates'}
                                    </button>
                                </div>

                                {hasOpenTables && (
                                    <div className="p-3 rounded-xl bg-amber-50 border border-amber-300 text-xs font-bold text-amber-900">
                                        ⚠️ Open tables/orders exist right now. Finish settling before restarting for an update.
                                    </div>
                                )}

                                {updateCheckRes && (
                                    <div className="p-4 rounded-xl border border-gray-200 bg-white text-xs space-y-2">
                                        <div className="font-bold text-gray-900">
                                            Status: {updateCheckRes.status === 'available' ? `New Version v${updateCheckRes.latestVersion} Available!` : updateCheckRes.status === 'dev' ? 'Development Mode' : updateCheckRes.error ? 'Check Failed' : 'You are on the latest version'}
                                        </div>
                                        {updateCheckRes.releaseNotes && (
                                            <p className="text-gray-600 whitespace-pre-wrap">{updateCheckRes.releaseNotes}</p>
                                        )}
                                        {updateCheckRes.error && <p className="text-rose-600">{updateCheckRes.error}</p>}
                                        {updateCheckRes.status === 'available' && (
                                            <button type="button" onClick={handleInstallUpdate} className="px-4 py-2 bg-emerald-600 text-white font-bold rounded-xl cursor-pointer">
                                                ⬆️ Auto-Backup & Install Update
                                            </button>
                                        )}
                                    </div>
                                )}
                            </div>
                        )}

                        {/* 9. HELP / SUPPORT */}
                        {activeTab === 'help' && (
                            <div className="space-y-4">
                                <h3 className="text-base font-black text-gray-900">🆘 Help & Dine360 Support</h3>
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                                    <div className="p-3.5 rounded-xl bg-gray-50 border border-gray-200">
                                        <span className="text-gray-500 block">App Version</span>
                                        <strong className="font-black text-gray-900">v{appVersion}</strong>
                                    </div>
                                    <div className="p-3.5 rounded-xl bg-gray-50 border border-gray-200">
                                        <span className="text-gray-500 block">Restaurant ID</span>
                                        <strong className="font-mono font-bold text-gray-900">{restaurantId || 'N/A'}</strong>
                                    </div>
                                </div>

                                <div className="space-y-2">
                                    <label className="block text-xs font-bold text-gray-700">Describe Problem (Version, ID & last error attach automatically — never PINs)</label>
                                    <textarea
                                        rows={3}
                                        value={problemDesc}
                                        onChange={e => setProblemDesc(e.target.value)}
                                        placeholder="Describe any issue with printer, KOT, billing, or sync..."
                                        className="w-full border border-gray-300 rounded-xl p-3 text-xs"
                                    />
                                    <button type="button" onClick={handleCopyProblemReport} className="px-5 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs rounded-xl cursor-pointer">
                                        💬 Send Problem Report on WhatsApp
                                    </button>
                                </div>
                            </div>
                        )}

                        {/* 11. LOGOUT (STAFF VS RESTAURANT) */}
                        {activeTab === 'logout' && (
                            <div className="space-y-5">
                                <h3 className="text-base font-black text-gray-900">🚪 Logout Options</h3>

                                <div className="p-4 rounded-xl border border-gray-200 bg-gray-50 space-y-2">
                                    <h4 className="text-sm font-black text-gray-900">1. Staff Logout / Switch Staff</h4>
                                    <p className="text-xs text-gray-600">
                                        Returns to the PIN screen so another Cashier or Manager can sign in. Open tables & bills stay completely safe.
                                    </p>
                                    <button type="button" onClick={() => { onClose(); onStaffLogout && onStaffLogout(); }} className="px-4 py-2 bg-slate-900 hover:bg-black text-white font-bold text-xs rounded-xl cursor-pointer">
                                        👤 Exit to Staff PIN Screen
                                    </button>
                                </div>

                                {isManager && (
                                    <div className="p-4 rounded-xl border border-rose-200 bg-rose-50/60 space-y-3">
                                        <h4 className="text-sm font-black text-rose-900">2. Restaurant Logout (Remove from This Device)</h4>
                                        <p className="text-xs text-rose-700">
                                            Unlinks this restaurant terminal so another restaurant can log in. Take a backup before proceeding.
                                        </p>
                                        <div className="flex flex-wrap gap-2">
                                            <button type="button" onClick={handleBackupNow} className="px-3.5 py-2 bg-white border border-gray-300 text-gray-800 font-bold text-xs rounded-xl cursor-pointer">
                                                💾 Backup First
                                            </button>
                                            {!showDeviceLogoutConfirm && (
                                                <button type="button" onClick={() => setShowDeviceLogoutConfirm(true)} className="px-3.5 py-2 bg-rose-600 hover:bg-rose-700 text-white font-bold text-xs rounded-xl cursor-pointer">
                                                    ⚠️ Remove Restaurant Account
                                                </button>
                                            )}
                                        </div>

                                        {showDeviceLogoutConfirm && (
                                            <form onSubmit={handleDeviceLogout} className="p-3 bg-white rounded-xl border border-rose-300 space-y-2">
                                                <label className="block text-xs font-bold text-rose-800">Enter Manager PIN to confirm Restaurant Logout:</label>
                                                <div className="flex gap-2">
                                                    <input
                                                        type="password"
                                                        inputMode="numeric"
                                                        maxLength={6}
                                                        value={deviceLogoutPin}
                                                        onChange={e => setDeviceLogoutPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                                                        placeholder="Manager PIN"
                                                        className="border border-rose-300 rounded-lg px-3 py-1.5 text-xs font-mono tracking-widest"
                                                        required
                                                    />
                                                    <button type="submit" disabled={deviceLogoutBusy || logoutLockSecs > 0} className="px-4 py-1.5 bg-rose-600 hover:bg-rose-700 disabled:opacity-40 text-white font-bold text-xs rounded-lg cursor-pointer">
                                                        {logoutLockSecs > 0 ? `Locked (${logoutLockSecs}s)` : deviceLogoutBusy ? 'Removing...' : 'Confirm Logout'}
                                                    </button>
                                                    <button type="button" onClick={() => setShowDeviceLogoutConfirm(false)} className="px-3 py-1.5 bg-gray-100 text-xs font-bold rounded-lg cursor-pointer">
                                                        Cancel
                                                    </button>
                                                </div>
                                            </form>
                                        )}
                                    </div>
                                )}
                            </div>
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
}
