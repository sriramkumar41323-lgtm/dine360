import { useState, useEffect, useCallback } from 'react';
import { supabase } from './supabaseClient';
import { formatDisplayTicketNumber } from './utils/ticketSequence';
import { getProfileSettingsSync } from './utils/restaurantSettings';

const ipcRenderer = typeof window !== 'undefined' && window.require ? window.require('electron').ipcRenderer : null;

function classifyChannel(orderType, tableNumber) {
    // Normalize so 'Dine-In', 'dine_in', 'Dine In' all classify the same.
    const typeNorm = String(orderType || '').toLowerCase().replace(/[^a-z]/g, '');
    const tableStr = String(tableNumber || '').trim();
    if (typeNorm === 'dinein') return 'Dine-In';
    if (['website', 'web', 'online', 'preorder'].includes(typeNorm)
        || /^takeaway\s*-\s*/i.test(tableStr) || /^web-/i.test(tableStr)) {
        return 'Website';
    }
    if (!typeNorm && tableStr && !/^takeaway/i.test(tableStr)) return 'Dine-In';
    return 'Takeaway';
}

// One display label per channel, used in the filter, bills table and details.
const CHANNEL_LABELS = {
    'Dine-In': 'Dine-In',
    'Takeaway': 'Counter Takeaway',
    'Website': 'Website Pre-Order'
};

// Merged-into-another-table and cancelled/void tickets must not count as
// revenue (the merged items are billed again on the master ticket).
function isCountableTicket(t) {
    const status = String(t?.status || '').toLowerCase();
    if (['merged', 'cancelled', 'canceled', 'void', 'voided'].includes(status)) return false;
    if (/merged|cancelled|canceled/i.test(String(t?.payment_method || ''))) return false;
    return true;
}

function getIstDateString(daysAgo = 0) {
    return new Date(Date.now() - daysAgo * 86400000).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

export default function AdminDashboard({ onNavigate, currentUser, restaurantId: propRestaurantId }) {
    const effectiveRestaurantId = propRestaurantId || localStorage.getItem('dine360_restaurant_id') || '';
    const currency = getProfileSettingsSync(effectiveRestaurantId)?.currency || '₹';

    const [metrics, setMetrics] = useState(null);
    const [loading, setLoading] = useState(true);
    const [searchQuery, setSearchQuery] = useState('');
    const [filterType, setFilterType] = useState('All');
    const [selectedTicket, setSelectedTicket] = useState(null);

    // Operational read-only snapshots
    const [pendingQueue, setPendingQueue] = useState([]);
    const [lowStockItems, setLowStockItems] = useState([]);
    const [totalInventoryCount, setTotalInventoryCount] = useState(0);
    const [reservations, setReservations] = useState([]);
    const [activeTab, setActiveTab] = useState('overview'); // 'overview' | 'reservations'
    const [resFilter, setResFilter] = useState('All');
    const [resSearch, setResSearch] = useState('');

    // Sync status: 'synced' | 'pending' | 'offline'
    const [syncState, setSyncState] = useState({
        status: navigator.onLine ? 'synced' : 'offline',
        pendingCount: 0,
        lastChecked: null
    });

    const formatMoney = (val) => `${currency}${Number(val || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    const formatCompactMoney = (val) => `${currency}${Number(val || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

    // ─── Fetch Read-Only Operational Snapshots (Pending Orders, Low Stock, Reservations, Sync Check) ───
    const fetchOperationalFeeds = useCallback(async (localTodayOrdersCount = null) => {
        if (!effectiveRestaurantId || !navigator.onLine) {
            setSyncState({
                status: 'offline',
                pendingCount: 0,
                lastChecked: new Date().toISOString()
            });
            return;
        }

        try {
            const todayIST = getIstDateString(0);

            const [ordersRes, invRes, resvRes, cloudTodayRes] = await Promise.all([
                supabase
                    .from('restaurant_orders')
                    .select('*')
                    .eq('restaurant_id', effectiveRestaurantId)
                    .in('status', ['Pending', 'pending', 'KOT_Printed', 'kot_printed', 'Preparing', 'Ready'])
                    .order('created_at', { ascending: true }),
                supabase
                    .from('inventory')
                    .select('id, item_id, name, category, stock_qty, is_active')
                    .eq('restaurant_id', effectiveRestaurantId)
                    .order('name', { ascending: true }),
                supabase
                    .from('table_reservations')
                    .select('*')
                    .eq('restaurant_id', effectiveRestaurantId)
                    .order('booking_date', { ascending: false })
                    .order('start_time', { ascending: true }),
                supabase
                    .from('sales_tickets')
                    .select('ticket_id', { count: 'exact', head: true })
                    .eq('restaurant_id', effectiveRestaurantId)
                    .eq('status', 'paid')
                    .gte('created_at', `${todayIST}T00:00:00+05:30`)
            ]);

            if (!ordersRes.error && ordersRes.data) {
                setPendingQueue(ordersRes.data);
            }

            if (!invRes.error && invRes.data) {
                setTotalInventoryCount(invRes.data.length);
                const flagged = invRes.data.filter(item => {
                    const inactive = item.is_active === false || item.is_available === false;
                    const lowQty = item.stock_qty !== null && item.stock_qty !== undefined && Number(item.stock_qty) <= 10;
                    return inactive || lowQty;
                });
                setLowStockItems(flagged);
            }

            if (!resvRes.error && resvRes.data) {
                setReservations(resvRes.data);
            }

            let pendingCount = 0;
            if (ipcRenderer?.invoke) {
                const syncRes = await ipcRenderer.invoke('get-sync-status').catch(() => null);
                if (syncRes && typeof syncRes.pendingCount === 'number') pendingCount = syncRes.pendingCount;
            } else if (window.electronAPI?.getSyncStatus) {
                const syncRes = await window.electronAPI.getSyncStatus().catch(() => null);
                if (syncRes && typeof syncRes.pendingCount === 'number') pendingCount = syncRes.pendingCount;
            } else {
                const cloudCount = typeof cloudTodayRes?.count === 'number' ? cloudTodayRes.count : null;
                pendingCount = (localTodayOrdersCount !== null && cloudCount !== null && localTodayOrdersCount > cloudCount)
                    ? (localTodayOrdersCount - cloudCount)
                    : 0;
            }

            setSyncState({
                status: pendingCount > 0 ? 'pending' : 'synced',
                pendingCount,
                lastChecked: new Date().toISOString()
            });
        } catch (err) {
            console.warn('Operational feeds check error:', err);
            setSyncState({
                status: 'offline',
                pendingCount: 0,
                lastChecked: new Date().toISOString()
            });
        }
    }, [effectiveRestaurantId]);

    // ─── Browser-Only Fallback (when not running inside Electron SQLite) ───
    const fetchBrowserFallbackMetrics = useCallback(async () => {
        if (!effectiveRestaurantId) {
            setMetrics(null);
            setLoading(false);
            return;
        }
        try {
            const todayDate = getIstDateString(0);
            const yesterdayDate = getIstDateString(1);

            const [{ data: cloudTickets }, { data: cloudItems }] = await Promise.all([
                supabase
                    .from('sales_tickets')
                    .select('*')
                    .eq('restaurant_id', effectiveRestaurantId)
                    .eq('status', 'paid')
                    .order('created_at', { ascending: false })
                    .limit(300),
                supabase
                    .from('sales_ticket_items')
                    .select('*')
                    .eq('restaurant_id', effectiveRestaurantId)
            ]);

            const itemsByTicket = {};
            (cloudItems || []).forEach(ti => {
                if (!itemsByTicket[ti.ticket_id]) itemsByTicket[ti.ticket_id] = [];
                itemsByTicket[ti.ticket_id].push(ti);
            });

            const toIstDay = (iso) => {
                try {
                    return new Date(iso).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
                } catch {
                    return '';
                }
            };

            const countable = (cloudTickets || []).filter(isCountableTicket);
            const todayTickets = countable.filter(t => toIstDay(t.created_at) === todayDate);
            const yesterdayTickets = countable.filter(t => toIstDay(t.created_at) === yesterdayDate);

            const computeSet = (list) => {
                const paymentBreakup = { cash: 0, upi: 0, card: 0, other: 0 };
                let total_revenue = 0;
                let subtotal = 0;
                let tax = 0;
                let dine_in_revenue = 0, dine_in_orders = 0;
                let takeaway_revenue = 0, takeaway_orders = 0;
                let website_revenue = 0, website_orders = 0;

                list.forEach(t => {
                    const grand = Number(t.grand_total || 0);
                    total_revenue += grand;
                    subtotal += Number(t.subtotal || 0);
                    tax += Number(t.tax || 0);

                    const ch = classifyChannel(t.order_type, t.table_number);
                    if (ch === 'Dine-In') { dine_in_orders++; dine_in_revenue += grand; }
                    else if (ch === 'Website') { website_orders++; website_revenue += grand; }
                    else { takeaway_orders++; takeaway_revenue += grand; }

                    const pm = String(t.payment_method || 'Cash');
                    const cashM = pm.match(/Cash:\s*₹?([\d.]+)/i);
                    const upiM = pm.match(/UPI:\s*₹?([\d.]+)/i);
                    const cardM = pm.match(/Card:\s*₹?([\d.]+)/i);
                    if (cashM || upiM || cardM) {
                        if (cashM) paymentBreakup.cash += Number(cashM[1] || 0);
                        if (upiM) paymentBreakup.upi += Number(upiM[1] || 0);
                        if (cardM) paymentBreakup.card += Number(cardM[1] || 0);
                    } else if (/upi/i.test(pm)) paymentBreakup.upi += grand;
                    else if (/card/i.test(pm)) paymentBreakup.card += grand;
                    else if (/cash/i.test(pm)) paymentBreakup.cash += grand;
                    else paymentBreakup.other += grand;
                });

                return {
                    summary: {
                        total_revenue,
                        total_orders: list.length,
                        avg_order_value: list.length ? total_revenue / list.length : 0,
                        subtotal,
                        tax,
                        dine_in_orders,
                        dine_in_revenue,
                        takeaway_orders,
                        takeaway_revenue,
                        website_orders,
                        website_revenue
                    },
                    paymentBreakup
                };
            };

            const todaySet = computeSet(todayTickets);
            const yestSet = computeSet(yesterdayTickets);

            const itemMap = {};
            todayTickets.forEach(t => {
                const ticketItems = itemsByTicket[t.ticket_id] || [];
                const grossOf = (ti) => Number(ti.price_at_time || 0) * Number(ti.quantity || 1);
                const ticketGross = ticketItems.reduce((s, ti) => s + grossOf(ti), 0);
                // Allocate the ticket discount proportionally across its
                // items so top-item revenue is net, not gross.
                const discount = Math.max(0, Number(t.discount || 0));
                const netFactor = ticketGross > 0 ? Math.max(0, ticketGross - discount) / ticketGross : 1;
                ticketItems.forEach(ti => {
                    const key = ti.item_name || 'Item';
                    if (!itemMap[key]) itemMap[key] = { name: key, category: 'General', total_qty: 0, total_sales: 0, gross_sales: 0 };
                    itemMap[key].total_qty += Number(ti.quantity || 1);
                    itemMap[key].gross_sales += grossOf(ti);
                    itemMap[key].total_sales += grossOf(ti) * netFactor;
                });
            });

            const recentTickets = todayTickets.map(t => ({
                ...t,
                item_summary: (itemsByTicket[t.ticket_id] || []).map(i => `${i.item_name} (x${i.quantity || 1})`).join(', ')
            }));

            setMetrics({
                summary: {
                    ...todaySet.summary,
                    today_revenue: todaySet.summary.total_revenue,
                    today_orders: todaySet.summary.total_orders,
                    yesterday_revenue: yestSet.summary.total_revenue,
                    yesterday_orders: yestSet.summary.total_orders,
                    today_date: todayDate,
                    yesterday_date: yesterdayDate
                },
                paymentBreakup: todaySet.paymentBreakup,
                yesterdaySummary: yestSet.summary,
                topItems: Object.values(itemMap).sort((a, b) => b.total_qty - a.total_qty).slice(0, 5),
                categories: [],
                pendingLocalTickets: [],
                recentTickets
            });
            await fetchOperationalFeeds(todayTickets.length);
        } catch (err) {
            console.error('Browser fallback dashboard error:', err);
        } finally {
            setLoading(false);
        }
    }, [effectiveRestaurantId, fetchOperationalFeeds]);

    // ─── Primary Dashboard Load: Local SQLite Truth (Matches Reports Export 100%) ───
    const loadDashboardMetrics = useCallback((showSpinner = false) => {
        if (showSpinner) setLoading(true);

        if (ipcRenderer) {
            ipcRenderer.once('get-dashboard-data-response', (event, response) => {
                if (response && response.success) {
                    setMetrics(response.data);
                    fetchOperationalFeeds(response.data?.summary?.today_orders ?? 0);
                }
                setLoading(false);
            });
            ipcRenderer.send('get-dashboard-data');
        } else if (window.electronAPI?.getDashboardData) {
            const cleanup = window.electronAPI.onDashboardDataResponse((res) => {
                if (cleanup) cleanup();
                if (res && res.success) {
                    setMetrics(res.data);
                    fetchOperationalFeeds(res.data?.summary?.today_orders ?? 0);
                }
                setLoading(false);
            });
            window.electronAPI.getDashboardData();
        } else {
            fetchBrowserFallbackMetrics();
        }
    }, [fetchBrowserFallbackMetrics, fetchOperationalFeeds]);

    useEffect(() => {
        loadDashboardMetrics(true);

        const handleOnline = () => fetchOperationalFeeds(metrics?.summary?.today_orders ?? null);
        const handleOffline = () => setSyncState(prev => ({ ...prev, status: 'offline' }));
        window.addEventListener('online', handleOnline);
        window.addEventListener('offline', handleOffline);

        let channel = null;
        if (effectiveRestaurantId) {
            channel = supabase
                .channel(`owner_dashboard_live_${effectiveRestaurantId}`)
                .on('postgres_changes', {
                    event: '*',
                    schema: 'public',
                    table: 'restaurant_orders',
                    filter: `restaurant_id=eq.${effectiveRestaurantId}`
                }, () => {
                    fetchOperationalFeeds(metrics?.summary?.today_orders ?? null);
                })
                .on('postgres_changes', {
                    event: '*',
                    schema: 'public',
                    table: 'inventory',
                    filter: `restaurant_id=eq.${effectiveRestaurantId}`
                }, () => {
                    fetchOperationalFeeds(metrics?.summary?.today_orders ?? null);
                })
                .on('postgres_changes', {
                    event: '*',
                    schema: 'public',
                    table: 'table_reservations',
                    filter: `restaurant_id=eq.${effectiveRestaurantId}`
                }, () => {
                    fetchOperationalFeeds(metrics?.summary?.today_orders ?? null);
                })
                .subscribe();
        }

        return () => {
            window.removeEventListener('online', handleOnline);
            window.removeEventListener('offline', handleOffline);
            if (channel) supabase.removeChannel(channel);
        };
    }, [effectiveRestaurantId, loadDashboardMetrics]); // eslint-disable-line react-hooks/exhaustive-deps

    // Derived dashboard values (exact SQLite Today & Yesterday parity)
    const summary = metrics?.summary || {};
    const paymentBreakup = metrics?.paymentBreakup || { cash: 0, upi: 0, card: 0, other: 0 };
    const yesterdaySummary = metrics?.yesterdaySummary || { total_revenue: 0, total_orders: 0 };
    const topItems = (metrics?.topItems || []).slice(0, 5);
    const categories = metrics?.categories || [];
    const pendingLocalTickets = metrics?.pendingLocalTickets || [];
    const recentTickets = metrics?.recentTickets || [];

    const todayRev = Number(summary.today_revenue ?? summary.total_revenue ?? 0);
    const yestRev = Number(yesterdaySummary.total_revenue ?? summary.yesterday_revenue ?? 0);
    const revDiff = todayRev - yestRev;
    const revPct = yestRev > 0 ? ((revDiff / yestRev) * 100) : null;

    const totalPay = Math.max(
        Number(paymentBreakup.cash || 0) + Number(paymentBreakup.upi || 0) + Number(paymentBreakup.card || 0) + Number(paymentBreakup.other || 0),
        1
    );
    const totalChannel = Math.max(todayRev, 1);

    // Combine online pending orders + offline open local tables
    const takeawayQueueOrders = pendingQueue.filter(o => {
        const ot = String(o.order_type || '').toLowerCase();
        const tn = String(o.table_name || '').toLowerCase();
        return ot === 'takeaway' || ot === 'website' || ot === 'delivery' || tn.startsWith('takeaway');
    });
    const qrPendingDineIn = pendingQueue.filter(o => !takeawayQueueOrders.includes(o));

    const filteredTickets = recentTickets.filter(t => {
        const channel = classifyChannel(t.order_type, t.table_number);
        const matchesType = filterType === 'All' || channel === filterType;
        const matchesSearch = searchQuery === '' ||
            String(t.ticket_id).includes(searchQuery) ||
            (t.item_summary && t.item_summary.toLowerCase().includes(searchQuery.toLowerCase())) ||
            (t.table_number && t.table_number.toLowerCase().includes(searchQuery.toLowerCase()));
        return matchesType && matchesSearch;
    });

    const maxCategorySales = Math.max(...categories.map(c => Number(c.total_sales || 0)), 1);

    const formatIST = (isoString) => {
        if (!isoString) return 'N/A';
        try {
            const parsed = typeof isoString === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(isoString)
                ? new Date(`${isoString.replace(' ', 'T')}Z`)
                : new Date(isoString);
            return parsed.toLocaleString('en-IN', {
                timeZone: 'Asia/Kolkata',
                day: '2-digit',
                month: 'short',
                year: 'numeric',
                hour: '2-digit',
                minute: '2-digit',
                hour12: true
            });
        } catch {
            return isoString;
        }
    };

    const formatTime12h = (timeStr) => {
        if (!timeStr) return '';
        try {
            const parts = timeStr.split(':');
            const h = parseInt(parts[0], 10);
            const m = parseInt(parts[1], 10);
            const ampm = h >= 12 ? 'PM' : 'AM';
            const hour12 = h % 12 || 12;
            return `${hour12}:${String(m).padStart(2, '0')} ${ampm}`;
        } catch {
            return timeStr;
        }
    };

    const formatReservationSlot = (startTime, endTime) => {
        if (!startTime) return 'Not Specified';
        const s = formatTime12h(startTime);
        if (!endTime) return `${s} (Approx 75m)`;
        return `${s} – ${formatTime12h(endTime)}`;
    };

    const todayDateIST = getIstDateString(0);
    const filteredReservations = reservations.filter(r => {
        const q = (resSearch || '').toLowerCase().trim();
        const matchesSearch = !q ||
            (r.customer_name && r.customer_name.toLowerCase().includes(q)) ||
            (r.phone && r.phone.includes(q)) ||
            (r.table_id && r.table_id.toLowerCase().includes(q));
        if (!matchesSearch) return false;
        if (resFilter === 'Today') return r.booking_date === todayDateIST;
        if (resFilter === 'Confirmed') return r.status === 'Confirmed' || r.status === 'Pending';
        if (resFilter === 'Completed') return r.status === 'Completed';
        if (resFilter === 'Cancelled') return r.status === 'Cancelled';
        return true;
    });

    const activeReservationsCount = reservations.filter(r => r.status === 'Confirmed' || r.status === 'Pending').length;
    const todayReservationsCount = reservations.filter(r => r.booking_date === todayDateIST).length;

    const parseOrderItems = (rawItems) => {
        if (Array.isArray(rawItems)) return rawItems;
        if (typeof rawItems === 'string') {
            try { return JSON.parse(rawItems); } catch { return []; }
        }
        return [];
    };

    return (
        <div className="min-h-screen bg-gray-50 flex flex-col font-sans">
            {/* Read-Only Header — View Only, Zero Settings / Billing Actions */}
            <header className="bg-white border-b border-gray-200 px-6 lg:px-8 py-4 flex flex-wrap justify-between items-center gap-4 shadow-sm sticky top-0 z-20">
                <div className="flex items-center gap-4">
                    <button
                        type="button"
                        onClick={() => onNavigate('pos')}
                        className="px-3.5 py-2 rounded-xl bg-gray-100 hover:bg-gray-200 text-gray-800 transition-colors flex items-center gap-2 font-bold text-xs cursor-pointer"
                    >
                        ← Back to POS
                    </button>
                    <div>
                        <h1 className="text-xl lg:text-2xl font-black text-gray-900 tracking-tight">Owner Sales Dashboard</h1>
                        <p className="text-xs text-gray-500 font-medium">
                            Today ({todayDateIST}) at a glance • Matches Reports Export (SQLite Truth)
                        </p>
                    </div>
                </div>

                <div className="flex items-center gap-3">
                    {/* Sync Status Pill */}
                    <div
                        className={`px-3 py-1.5 rounded-xl border text-xs font-bold flex items-center gap-2 ${
                            syncState.status === 'synced'
                                ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                : syncState.status === 'pending'
                                    ? 'bg-amber-50 text-amber-800 border-amber-200'
                                    : 'bg-rose-50 text-rose-700 border-rose-200'
                        }`}
                        title={metrics?.lastBackupTime ? `Last SQLite Backup: ${formatIST(metrics.lastBackupTime)}` : 'Local SQLite database active'}
                    >
                        <span className={`w-2 h-2 rounded-full ${
                            syncState.status === 'synced' ? 'bg-emerald-500' : syncState.status === 'pending' ? 'bg-amber-500 animate-pulse' : 'bg-rose-500'
                        }`} />
                        <span>
                            {syncState.status === 'synced'
                                ? 'Synced'
                                : syncState.status === 'pending'
                                    ? `Pending Sync (${syncState.pendingCount})`
                                    : 'Offline (SQLite Active)'}
                        </span>
                    </div>

                    <div className="bg-slate-100 px-3 py-1.5 rounded-xl border border-slate-200 flex items-center gap-2 text-xs font-bold text-slate-700">
                        <span className="w-2 h-2 rounded-full bg-emerald-500" />
                        <span>👤 {currentUser?.name || 'Manager'}</span>
                    </div>

                    <button
                        type="button"
                        onClick={() => loadDashboardMetrics(true)}
                        className="px-4 py-2 rounded-xl bg-emerald-50 text-emerald-700 border border-emerald-200 hover:bg-emerald-100 font-bold text-xs transition-all flex items-center gap-1.5 cursor-pointer"
                    >
                        🔄 Refresh
                    </button>
                </div>
            </header>

            {/* Subheader Tabs (Read-Only) */}
            <div className="bg-white border-b border-gray-200 px-6 lg:px-8 py-2.5 flex flex-wrap items-center justify-between gap-3 shadow-xs">
                <div className="flex items-center gap-2">
                    <button
                        type="button"
                        onClick={() => setActiveTab('overview')}
                        className={`px-4 py-2 rounded-lg font-bold text-xs transition-all flex items-center gap-2 cursor-pointer ${
                            activeTab === 'overview'
                                ? 'bg-emerald-600 text-white shadow-xs'
                                : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
                        }`}
                    >
                        <span>📊 Today Overview</span>
                    </button>
                    <button
                        type="button"
                        onClick={() => setActiveTab('reservations')}
                        className={`px-4 py-2 rounded-lg font-bold text-xs transition-all flex items-center gap-2 cursor-pointer ${
                            activeTab === 'reservations'
                                ? 'bg-emerald-600 text-white shadow-xs'
                                : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
                        }`}
                    >
                        <span>🍽️ Table Reservations</span>
                        {activeReservationsCount > 0 && (
                            <span className="bg-amber-400 text-slate-900 text-[11px] px-2 py-0.5 rounded-full font-extrabold">
                                {activeReservationsCount}
                            </span>
                        )}
                    </button>
                </div>

                <div className="text-[11px] text-gray-500 font-medium">
                    Read-only dashboard • Billing & Settings inside POS / Menu (`☰`)
                </div>
            </div>

            {loading ? (
                <div className="flex-1 flex items-center justify-center p-12">
                    <div className="text-center">
                        <div className="w-10 h-10 border-4 border-emerald-600 border-t-transparent rounded-full animate-spin mx-auto mb-3" />
                        <p className="text-gray-600 font-semibold text-sm">Loading Dashboard Metrics...</p>
                    </div>
                </div>
            ) : (
                <main className="flex-1 p-6 lg:p-8 max-w-7xl w-full mx-auto space-y-6">
                    {activeTab === 'reservations' ? (
                        <div className="space-y-6">
                            {/* Read-Only Reservation Stats */}
                            <div className="grid grid-cols-1 md:grid-cols-4 gap-5">
                                <div className="bg-white p-5 rounded-2xl border border-gray-200 shadow-sm">
                                    <span className="text-xs font-bold uppercase tracking-wider text-gray-400">Total Bookings</span>
                                    <div className="text-3xl font-extrabold text-gray-900 mt-2">{reservations.length}</div>
                                </div>
                                <div className="bg-white p-5 rounded-2xl border border-gray-200 shadow-sm">
                                    <span className="text-xs font-bold uppercase tracking-wider text-blue-500">Today&apos;s Bookings</span>
                                    <div className="text-3xl font-extrabold text-blue-700 mt-2">{todayReservationsCount}</div>
                                </div>
                                <div className="bg-white p-5 rounded-2xl border border-gray-200 shadow-sm">
                                    <span className="text-xs font-bold uppercase tracking-wider text-emerald-500">Active / Confirmed</span>
                                    <div className="text-3xl font-extrabold text-emerald-700 mt-2">{activeReservationsCount}</div>
                                </div>
                                <div className="bg-white p-5 rounded-2xl border border-gray-200 shadow-sm">
                                    <span className="text-xs font-bold uppercase tracking-wider text-gray-400">Completed / Cancelled</span>
                                    <div className="text-3xl font-extrabold text-gray-600 mt-2">
                                        {reservations.filter(r => r.status === 'Completed' || r.status === 'Cancelled').length}
                                    </div>
                                </div>
                            </div>

                            {/* Read-Only Reservations Table */}
                            <div className="bg-white rounded-2xl border border-gray-200 shadow-sm overflow-hidden">
                                <div className="px-6 py-4 border-b border-gray-100 bg-gray-50 flex flex-col md:flex-row md:items-center justify-between gap-4">
                                    <div>
                                        <h3 className="font-bold text-gray-900 text-base">Table Reservations (Read-Only)</h3>
                                        <p className="text-xs text-gray-500">Live booked slots synced from website &amp; POS</p>
                                    </div>
                                    <div className="flex flex-wrap items-center gap-3">
                                        <div className="flex bg-white border border-gray-200 rounded-lg p-1 text-xs font-semibold">
                                            {['All', 'Today', 'Confirmed', 'Completed', 'Cancelled'].map(f => (
                                                <button
                                                    key={f}
                                                    type="button"
                                                    onClick={() => setResFilter(f)}
                                                    className={`px-3 py-1 rounded-md cursor-pointer ${resFilter === f ? 'bg-emerald-600 text-white' : 'text-gray-600 hover:bg-gray-100'}`}
                                                >
                                                    {f}
                                                </button>
                                            ))}
                                        </div>
                                        <input
                                            type="text"
                                            placeholder="Search table, name, phone..."
                                            value={resSearch}
                                            onChange={(e) => setResSearch(e.target.value)}
                                            className="px-3 py-1.5 bg-white border border-gray-200 rounded-lg text-xs text-gray-800 focus:outline-none w-52 font-medium"
                                        />
                                    </div>
                                </div>

                                <div className="overflow-x-auto">
                                    <table className="w-full text-left text-sm text-gray-600">
                                        <thead className="bg-gray-100 text-gray-700 uppercase text-xs font-bold tracking-wider">
                                            <tr>
                                                <th className="px-6 py-3">Table</th>
                                                <th className="px-6 py-3">Customer</th>
                                                <th className="px-6 py-3">Booking Date</th>
                                                <th className="px-6 py-3">Reserved Window</th>
                                                <th className="px-6 py-3">Guests</th>
                                                <th className="px-6 py-3">Status</th>
                                            </tr>
                                        </thead>
                                        <tbody className="divide-y divide-gray-100">
                                            {filteredReservations.length === 0 ? (
                                                <tr>
                                                    <td colSpan="6" className="text-center py-10 text-gray-400 font-medium">
                                                        No reservations found matching current filter.
                                                    </td>
                                                </tr>
                                            ) : (
                                                filteredReservations.map(r => (
                                                    <tr key={r.id} className="hover:bg-gray-50/80">
                                                        <td className="px-6 py-3.5">
                                                            <span className="px-2.5 py-1 bg-indigo-50 text-indigo-700 font-extrabold rounded-lg border border-indigo-200 text-xs">
                                                                {r.table_id || 'Table'}
                                                            </span>
                                                        </td>
                                                        <td className="px-6 py-3.5">
                                                            <div className="font-bold text-gray-900">{r.customer_name || 'Guest'}</div>
                                                            <div className="text-xs text-gray-500">{r.phone}</div>
                                                        </td>
                                                        <td className="px-6 py-3.5 font-semibold text-gray-800">{r.booking_date}</td>
                                                        <td className="px-6 py-3.5">
                                                            <span className="px-2.5 py-1 bg-amber-50 border border-amber-200 text-amber-900 font-bold text-xs rounded-md">
                                                                {formatReservationSlot(r.start_time, r.end_time)}
                                                            </span>
                                                        </td>
                                                        <td className="px-6 py-3.5 font-semibold">{r.guests || 2} Persons</td>
                                                        <td className="px-6 py-3.5">
                                                            <span className={`px-2.5 py-1 rounded-full text-xs font-bold ${
                                                                r.status === 'Confirmed' || r.status === 'Pending'
                                                                    ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                                                                    : r.status === 'Completed'
                                                                        ? 'bg-blue-50 text-blue-700 border border-blue-200'
                                                                        : 'bg-rose-50 text-rose-700 border border-rose-200'
                                                            }`}>
                                                                {r.status || 'Confirmed'}
                                                            </span>
                                                        </td>
                                                    </tr>
                                                ))
                                            )}
                                        </tbody>
                                    </table>
                                </div>
                            </div>
                        </div>
                    ) : (
                        <>
                            {/* ROW 1: Today Hero Sales + Yesterday Compare + Payment Breakup + Channel Breakup */}
                            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
                                {/* 1 & 2. Ee Roju Sales (Big Number) + Ninna Sales Tho Compare */}
                                <div className="bg-gradient-to-br from-emerald-600 to-emerald-700 text-white p-6 rounded-2xl shadow-md flex flex-col justify-between">
                                    <div>
                                        <div className="flex items-center justify-between">
                                            <span className="text-xs font-bold uppercase tracking-wider text-emerald-100">
                                                Today&apos;s Sales (Ee Roju)
                                            </span>
                                            <span className="px-2 py-0.5 bg-white/20 rounded-full text-[11px] font-bold">
                                                {summary.today_orders || 0} Bills
                                            </span>
                                        </div>

                                        <div className="text-4xl lg:text-5xl font-black tracking-tight mt-3">
                                            {formatMoney(todayRev)}
                                        </div>

                                        <div className="mt-4 flex flex-wrap items-center gap-2">
                                            {revPct === null ? (
                                                <span className="px-2.5 py-1 rounded-lg bg-white/15 text-xs font-bold text-emerald-50">
                                                    Yesterday: {formatMoney(0)} (0 bills)
                                                </span>
                                            ) : (
                                                <span className={`px-2.5 py-1 rounded-lg text-xs font-extrabold flex items-center gap-1 ${
                                                    revDiff >= 0 ? 'bg-emerald-950/35 text-emerald-200' : 'bg-rose-950/50 text-rose-200'
                                                }`}>
                                                    <span>{revDiff >= 0 ? '▲' : '▼'}</span>
                                                    <span>{revDiff >= 0 ? '+' : ''}{revPct.toFixed(1)}% vs Yesterday</span>
                                                    <span className="opacity-80">({revDiff >= 0 ? '+' : ''}{formatCompactMoney(revDiff)})</span>
                                                </span>
                                            )}
                                        </div>
                                    </div>

                                    <div className="mt-5 pt-4 border-t border-white/20 grid grid-cols-3 gap-2 text-xs">
                                        <div>
                                            <span className="text-emerald-200 block text-[11px]">Yesterday</span>
                                            <strong className="font-bold">{formatCompactMoney(yestRev)}</strong>
                                            <span className="text-emerald-100/80 block text-[10px]">{yesterdaySummary.total_orders || 0} bills</span>
                                        </div>
                                        <div>
                                            <span className="text-emerald-200 block text-[11px]">Avg Bill</span>
                                            <strong className="font-bold">{formatCompactMoney(summary.avg_order_value || 0)}</strong>
                                        </div>
                                        <div>
                                            <span className="text-emerald-200 block text-[11px]">GST Collected</span>
                                            <strong className="font-bold">{formatCompactMoney(summary.tax || 0)}</strong>
                                        </div>
                                    </div>
                                </div>

                                {/* 3. Cash / UPI / Card Payment Breakup */}
                                <div className="bg-white p-6 rounded-2xl border border-gray-200 shadow-sm flex flex-col justify-between">
                                    <div>
                                        <div className="flex items-center justify-between mb-4">
                                            <h3 className="font-bold text-gray-900 text-base">Payment Breakup (Today)</h3>
                                            <span className="text-[11px] font-bold text-gray-400 uppercase">Cash • UPI • Card</span>
                                        </div>

                                        <div className="space-y-3.5">
                                            {[
                                                { label: '💵 Cash', amount: Number(paymentBreakup.cash || 0), bar: 'bg-emerald-500' },
                                                { label: '📱 UPI / QR', amount: Number(paymentBreakup.upi || 0), bar: 'bg-indigo-500' },
                                                { label: '💳 Card', amount: Number(paymentBreakup.card || 0), bar: 'bg-amber-500' },
                                                ...(Number(paymentBreakup.other || 0) > 0
                                                    ? [{ label: '🧾 Other', amount: Number(paymentBreakup.other || 0), bar: 'bg-slate-400' }]
                                                    : [])
                                            ].map(row => {
                                                const pct = todayRev > 0 ? Math.round((row.amount / totalPay) * 100) : 0;
                                                return (
                                                    <div key={row.label} className="space-y-1">
                                                        <div className="flex justify-between text-xs font-bold">
                                                            <span className="text-gray-700">{row.label}</span>
                                                            <span className="text-gray-900">
                                                                {formatMoney(row.amount)} <span className="text-gray-400 font-semibold">({pct}%)</span>
                                                            </span>
                                                        </div>
                                                        <div className="w-full bg-gray-100 h-2 rounded-full overflow-hidden">
                                                            <div className={`${row.bar} h-full rounded-full transition-all`} style={{ width: `${pct}%` }} />
                                                        </div>
                                                    </div>
                                                );
                                            })}
                                        </div>
                                    </div>

                                    <div className="mt-4 pt-3 border-t border-gray-100 flex justify-between text-xs font-bold text-gray-600">
                                        <span>Total Settled</span>
                                        <span className="text-gray-900">{formatMoney(todayRev)}</span>
                                    </div>
                                </div>

                                {/* 4. Dine-In / Takeaway / Website Order Channel Breakup */}
                                <div className="bg-white p-6 rounded-2xl border border-gray-200 shadow-sm flex flex-col justify-between">
                                    <div>
                                        <div className="flex items-center justify-between mb-4">
                                            <h3 className="font-bold text-gray-900 text-base">Channel Breakup (Today)</h3>
                                            <span className="text-[11px] font-bold text-gray-400 uppercase">Dine-In • Takeaway • Web</span>
                                        </div>

                                        <div className="space-y-3.5">
                                            {[
                                                {
                                                    label: '🍽️ Dine-In Tables',
                                                    orders: Number(summary.dine_in_orders || 0),
                                                    amount: Number(summary.dine_in_revenue || 0),
                                                    bar: 'bg-blue-500'
                                                },
                                                {
                                                    label: '🛍️ Counter Takeaway',
                                                    orders: Number(summary.takeaway_orders || 0),
                                                    amount: Number(summary.takeaway_revenue || 0),
                                                    bar: 'bg-orange-500'
                                                },
                                                {
                                                    label: '🌐 Website Pre-Orders',
                                                    orders: Number(summary.website_orders || 0),
                                                    amount: Number(summary.website_revenue || 0),
                                                    bar: 'bg-purple-500'
                                                }
                                            ].map(ch => {
                                                const pct = todayRev > 0 ? Math.round((ch.amount / totalChannel) * 100) : 0;
                                                return (
                                                    <div key={ch.label} className="space-y-1">
                                                        <div className="flex justify-between text-xs font-bold">
                                                            <span className="text-gray-700">
                                                                {ch.label} <span className="text-gray-400 font-semibold">({ch.orders})</span>
                                                            </span>
                                                            <span className="text-gray-900">{formatMoney(ch.amount)}</span>
                                                        </div>
                                                        <div className="w-full bg-gray-100 h-2 rounded-full overflow-hidden">
                                                            <div className={`${ch.bar} h-full rounded-full transition-all`} style={{ width: `${pct}%` }} />
                                                        </div>
                                                    </div>
                                                );
                                            })}
                                        </div>
                                    </div>

                                    <div className="mt-4 pt-3 border-t border-gray-100 flex justify-between text-xs font-bold text-gray-600">
                                        <span>Total Orders Today</span>
                                        <span className="text-emerald-700">{summary.today_orders || 0} Orders</span>
                                    </div>
                                </div>
                            </div>

                            {/* ROW 2: Top 5 Items | Pending Orders (Takeaway Queue + Open Tables) | Low Stock */}
                            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
                                {/* 5. Top 5 Items (Today) */}
                                <div className="bg-white rounded-2xl border border-gray-200 shadow-sm overflow-hidden flex flex-col">
                                    <div className="px-5 py-4 border-b border-gray-100 bg-gray-50 flex justify-between items-center">
                                        <h3 className="font-bold text-gray-900 text-sm">🏆 Top 5 Items (Today)</h3>
                                        <span className="text-[11px] text-gray-400 font-semibold">By Quantity • Net of Discount</span>
                                    </div>
                                    <div className="p-5 flex-1 divide-y divide-gray-100">
                                        {topItems.length === 0 ? (
                                            <p className="text-xs text-gray-400 text-center py-8 font-medium">No items sold today yet.</p>
                                        ) : (
                                            topItems.map((item, idx) => (
                                                <div key={`${item.name}-${idx}`} className="py-2.5 flex items-center justify-between first:pt-0 last:pb-0">
                                                    <div className="flex items-center gap-2.5 min-w-0">
                                                        <span className={`w-6 h-6 rounded-full shrink-0 flex items-center justify-center text-[11px] font-extrabold ${
                                                            idx === 0 ? 'bg-amber-100 text-amber-800' : idx === 1 ? 'bg-gray-200 text-gray-700' : 'bg-orange-50 text-orange-700'
                                                        }`}>
                                                            {idx + 1}
                                                        </span>
                                                        <div className="truncate">
                                                            <div className="font-bold text-gray-800 text-xs truncate">{item.name}</div>
                                                            <div className="text-[11px] text-gray-400">{item.category}</div>
                                                        </div>
                                                    </div>
                                                    <div className="text-right shrink-0 ml-2">
                                                        <span className="block font-extrabold text-gray-900 text-xs">{item.total_qty} sold</span>
                                                        <span className="text-[11px] text-emerald-600 font-bold">{formatCompactMoney(item.net_sales ?? item.total_sales)}</span>
                                                    </div>
                                                </div>
                                            ))
                                        )}
                                    </div>
                                </div>

                                {/* 6. Pending Orders (Takeaway Queue + Active Dine-In) */}
                                <div className="bg-white rounded-2xl border border-gray-200 shadow-sm overflow-hidden flex flex-col">
                                    <div className="px-5 py-4 border-b border-gray-100 bg-gray-50 flex justify-between items-center">
                                        <h3 className="font-bold text-gray-900 text-sm">⏳ Pending Orders &amp; Takeaway Queue</h3>
                                        <span className={`px-2 py-0.5 rounded-full text-[11px] font-extrabold ${
                                            (takeawayQueueOrders.length + qrPendingDineIn.length + pendingLocalTickets.length) > 0
                                                ? 'bg-orange-100 text-orange-800'
                                                : 'bg-gray-100 text-gray-500'
                                        }`}>
                                            {takeawayQueueOrders.length + qrPendingDineIn.length + pendingLocalTickets.length}
                                        </span>
                                    </div>
                                    <div className="p-5 flex-1 space-y-3 max-h-72 overflow-y-auto">
                                        {takeawayQueueOrders.length === 0 && qrPendingDineIn.length === 0 && pendingLocalTickets.length === 0 ? (
                                            <p className="text-xs text-gray-400 text-center py-8 font-medium">All queues clear — no pending orders right now.</p>
                                        ) : (
                                            <>
                                                {takeawayQueueOrders.map(order => {
                                                    const items = parseOrderItems(order.items);
                                                    return (
                                                        <div key={`tq-${order.id}`} className="p-3 rounded-xl border border-purple-200 bg-purple-50/60">
                                                            <div className="flex justify-between items-start gap-2">
                                                                <div>
                                                                    <span className="text-[10px] font-extrabold uppercase px-1.5 py-0.5 rounded bg-purple-200 text-purple-900">
                                                                        {CHANNEL_LABELS[classifyChannel(order.order_type, order.table_name)]}
                                                                    </span>
                                                                    <div className="font-bold text-gray-900 text-xs mt-1">
                                                                        {order.customer_name || order.table_name || 'Customer'}
                                                                        {order.customer_phone ? ` (${order.customer_phone})` : ''}
                                                                    </div>
                                                                </div>
                                                                <span className="font-extrabold text-xs text-gray-900">{formatCompactMoney(order.total_amount || 0)}</span>
                                                            </div>
                                                            <div className="text-[11px] text-gray-600 mt-1 truncate">
                                                                {items.map(i => `${i.name} x${i.qty || i.quantity || 1}`).join(', ') || 'Pre-order items'}
                                                            </div>
                                                            <div className="text-[10px] font-bold text-purple-700 mt-1">
                                                                Status: {order.status || 'Pending'}
                                                            </div>
                                                        </div>
                                                    );
                                                })}

                                                {qrPendingDineIn.map(order => {
                                                    const items = parseOrderItems(order.items);
                                                    return (
                                                        <div key={`qr-${order.id}`} className="p-3 rounded-xl border border-amber-200 bg-amber-50/60">
                                                            <div className="flex justify-between items-center">
                                                                <span className="font-bold text-gray-900 text-xs">
                                                                    🍽️ {order.table_name || `Table ${order.table_id}`} (QR)
                                                                </span>
                                                                <span className="font-extrabold text-xs text-gray-900">{formatCompactMoney(order.total_amount || 0)}</span>
                                                            </div>
                                                            <div className="text-[11px] text-gray-600 mt-1 truncate">
                                                                {items.map(i => `${i.name} x${i.qty || i.quantity || 1}`).join(', ')}
                                                            </div>
                                                        </div>
                                                    );
                                                })}

                                                {pendingLocalTickets.map(t => (
                                                    <div key={`loc-${t.ticket_id}`} className="p-3 rounded-xl border border-blue-200 bg-blue-50/50">
                                                        <div className="flex justify-between items-center">
                                                            <span className="font-bold text-gray-900 text-xs">
                                                                🪑 Table {t.table_number || t.order_type} (Open Bill)
                                                            </span>
                                                            <span className="font-extrabold text-xs text-gray-900">{formatCompactMoney(t.grand_total || 0)}</span>
                                                        </div>
                                                        <div className="text-[11px] text-gray-600 mt-1 truncate">{t.item_summary || 'Open KOT items'}</div>
                                                    </div>
                                                ))}
                                            </>
                                        )}
                                    </div>
                                </div>

                                {/* 7. Low Stock & Unavailable Items */}
                                <div className="bg-white rounded-2xl border border-gray-200 shadow-sm overflow-hidden flex flex-col">
                                    <div className="px-5 py-4 border-b border-gray-100 bg-gray-50 flex justify-between items-center">
                                        <h3 className="font-bold text-gray-900 text-sm">📦 Low Stock / Off Items</h3>
                                        <span className={`px-2 py-0.5 rounded-full text-[11px] font-extrabold ${
                                            lowStockItems.length > 0 ? 'bg-rose-100 text-rose-700' : 'bg-emerald-100 text-emerald-700'
                                        }`}>
                                            {lowStockItems.length > 0 ? `${lowStockItems.length} Alert` : 'OK'}
                                        </span>
                                    </div>
                                    <div className="p-5 flex-1 max-h-72 overflow-y-auto divide-y divide-gray-100">
                                        {lowStockItems.length === 0 ? (
                                            <div className="text-center py-8">
                                                <div className="text-2xl mb-1">✅</div>
                                                <p className="text-xs font-bold text-emerald-700">
                                                    {totalInventoryCount > 0 ? `All ${totalInventoryCount} menu items are active & in stock` : 'No low stock alerts right now'}
                                                </p>
                                            </div>
                                        ) : (
                                            lowStockItems.map(item => {
                                                const isOff = item.is_active === false || item.is_available === false;
                                                return (
                                                    <div key={item.id || item.item_id} className="py-2.5 flex items-center justify-between first:pt-0 last:pb-0">
                                                        <div>
                                                            <div className="font-bold text-gray-900 text-xs">{item.name}</div>
                                                            <div className="text-[11px] text-gray-400">{item.category}</div>
                                                        </div>
                                                        <span className={`px-2 py-0.5 rounded-full text-[11px] font-extrabold ${
                                                            isOff ? 'bg-rose-100 text-rose-700' : 'bg-amber-100 text-amber-800'
                                                        }`}>
                                                            {isOff ? 'Turned Off' : `Qty: ${item.stock_qty}`}
                                                        </span>
                                                    </div>
                                                );
                                            })
                                        )}
                                    </div>
                                </div>
                            </div>

                            {/* ROW 3: Category Sales (Today) */}
                            {categories.length > 0 && (
                                <div className="bg-white rounded-2xl border border-gray-200 shadow-sm overflow-hidden">
                                    <div className="px-6 py-4 border-b border-gray-100 bg-gray-50 flex justify-between items-center">
                                        <h3 className="font-bold text-gray-900 text-base">Sales by Category (Today)</h3>
                                        <span className="text-xs text-gray-400 font-medium">Gross Item Revenue</span>
                                    </div>
                                    <div className="p-6 grid grid-cols-1 md:grid-cols-2 gap-4">
                                        {categories.map((cat, idx) => {
                                            const percent = Math.round((Number(cat.total_sales || 0) / maxCategorySales) * 100);
                                            return (
                                                <div key={idx} className="space-y-1.5">
                                                    <div className="flex justify-between text-xs">
                                                        <span className="font-bold text-gray-800">{cat.category}</span>
                                                        <span className="font-semibold text-gray-600">{formatMoney(cat.total_sales)} ({cat.total_qty} qty)</span>
                                                    </div>
                                                    <div className="w-full bg-gray-100 h-2 rounded-full overflow-hidden">
                                                        <div className="bg-emerald-500 h-full rounded-full" style={{ width: `${percent}%` }} />
                                                    </div>
                                                </div>
                                            );
                                        })}
                                    </div>
                                </div>
                            )}

                            {/* ROW 4: Today's Bills Table (Exact Match with Reports Export) */}
                            <div className="bg-white rounded-2xl border border-gray-200 shadow-sm overflow-hidden">
                                <div className="px-6 py-4 border-b border-gray-100 bg-gray-50 flex flex-col md:flex-row md:items-center justify-between gap-4">
                                    <div>
                                        <h3 className="font-bold text-gray-900 text-base">Today&apos;s Settled Bills</h3>
                                        <p className="text-xs text-gray-500">Exact records from local SQLite `tickets` matching CSV/PDF Reports Export</p>
                                    </div>

                                    <div className="flex items-center gap-3">
                                        <select
                                            value={filterType}
                                            onChange={(e) => setFilterType(e.target.value)}
                                            className="px-3 py-1.5 bg-white border border-gray-200 rounded-lg text-xs font-bold text-gray-700 focus:outline-none"
                                        >
                                            <option value="All">All Channels</option>
                                            <option value="Dine-In">Dine-In</option>
                                            <option value="Takeaway">{CHANNEL_LABELS.Takeaway}</option>
                                            <option value="Website">{CHANNEL_LABELS.Website}</option>
                                        </select>

                                        <input
                                            type="text"
                                            placeholder="Search Ticket #, table or item..."
                                            value={searchQuery}
                                            onChange={(e) => setSearchQuery(e.target.value)}
                                            className="px-3 py-1.5 bg-white border border-gray-200 rounded-lg text-xs text-gray-800 focus:outline-none w-56 font-medium"
                                        />
                                    </div>
                                </div>

                                <div className="overflow-x-auto">
                                    <table className="w-full text-left text-sm text-gray-600">
                                        <thead className="bg-gray-100 text-gray-700 uppercase text-xs font-bold tracking-wider">
                                            <tr>
                                                <th className="px-6 py-3">Ticket #</th>
                                                <th className="px-6 py-3">Channel</th>
                                                <th className="px-6 py-3">Table / Customer</th>
                                                <th className="px-6 py-3">Items Summary</th>
                                                <th className="px-6 py-3">Payment</th>
                                                <th className="px-6 py-3">Grand Total</th>
                                                <th className="px-6 py-3">Time</th>
                                                <th className="px-6 py-3 text-right">View</th>
                                            </tr>
                                        </thead>
                                        <tbody className="divide-y divide-gray-100">
                                            {filteredTickets.length === 0 ? (
                                                <tr>
                                                    <td colSpan="8" className="text-center py-8 text-gray-400 font-medium text-xs">
                                                        No settled bills today matching criteria.
                                                    </td>
                                                </tr>
                                            ) : (
                                                filteredTickets.map(t => {
                                                    const ch = classifyChannel(t.order_type, t.table_number);
                                                    return (
                                                        <tr key={t.ticket_id} className="hover:bg-gray-50/80 transition-colors">
                                                            <td className="px-6 py-3.5 font-bold text-gray-900" title={`ID: ${t.ticket_id}`}>
                                                                {formatDisplayTicketNumber(t.ticket_id)}
                                                            </td>
                                                            <td className="px-6 py-3.5">
                                                                <span className={`px-2.5 py-0.5 rounded-full text-xs font-bold border ${
                                                                    ch === 'Dine-In'
                                                                        ? 'bg-blue-50 text-blue-700 border-blue-200'
                                                                        : ch === 'Website'
                                                                            ? 'bg-purple-50 text-purple-700 border-purple-200'
                                                                            : 'bg-amber-50 text-amber-700 border-amber-200'
                                                                }`}>
                                                                    {CHANNEL_LABELS[ch] || ch}
                                                                </span>
                                                            </td>
                                                            <td className="px-6 py-3.5 font-semibold text-gray-700 text-xs">{t.table_number || '-'}</td>
                                                            <td className="px-6 py-3.5 max-w-xs truncate font-medium text-gray-700 text-xs">
                                                                {t.item_summary || 'No item details'}
                                                            </td>
                                                            <td className="px-6 py-3.5 font-semibold text-gray-700 text-xs">{t.payment_method || 'Cash'}</td>
                                                            <td className="px-6 py-3.5 font-extrabold text-emerald-600">{formatMoney(t.grand_total)}</td>
                                                            <td className="px-6 py-3.5 text-xs text-gray-500">{formatIST(t.created_at)}</td>
                                                            <td className="px-6 py-3.5 text-right">
                                                                <button
                                                                    type="button"
                                                                    onClick={() => setSelectedTicket(t)}
                                                                    className="px-3 py-1 bg-gray-100 hover:bg-gray-200 text-gray-800 rounded font-semibold text-xs cursor-pointer"
                                                                >
                                                                    Details
                                                                </button>
                                                            </td>
                                                        </tr>
                                                    );
                                                })
                                            )}
                                        </tbody>
                                    </table>
                                </div>
                            </div>
                        </>
                    )}
                </main>
            )}

            {/* Read-Only Ticket Details Modal */}
            {selectedTicket && (
                <div className="fixed inset-0 bg-black/40 backdrop-blur-xs flex items-center justify-center p-4 z-50">
                    <div className="bg-white rounded-2xl shadow-xl max-w-md w-full p-6 border border-gray-200">
                        <div className="flex justify-between items-center border-b border-gray-100 pb-4 mb-4">
                            <div>
                                <h3 className="font-bold text-lg text-gray-900">Ticket {formatDisplayTicketNumber(selectedTicket.ticket_id)} Details</h3>
                                <p className="text-xs text-gray-400">{formatIST(selectedTicket.created_at)}</p>
                            </div>
                            <button
                                type="button"
                                onClick={() => setSelectedTicket(null)}
                                className="text-gray-400 hover:text-gray-600 font-bold text-lg px-2 cursor-pointer"
                            >
                                ✕
                            </button>
                        </div>

                        <div className="space-y-3 text-sm">
                            <div className="flex justify-between py-1 border-b border-gray-50">
                                <span className="text-gray-500 font-medium">Channel</span>
                                <span className="font-bold text-gray-800">{CHANNEL_LABELS[classifyChannel(selectedTicket.order_type, selectedTicket.table_number)]}</span>
                            </div>
                            {selectedTicket.table_number && (
                                <div className="flex justify-between py-1 border-b border-gray-50">
                                    <span className="text-gray-500 font-medium">Table / Customer</span>
                                    <span className="font-bold text-gray-800">{selectedTicket.table_number}</span>
                                </div>
                            )}
                            <div className="flex justify-between py-1 border-b border-gray-50">
                                <span className="text-gray-500 font-medium">Payment Method</span>
                                <span className="font-bold text-gray-800">{selectedTicket.payment_method || 'Cash'}</span>
                            </div>
                            <div className="py-2 border-b border-gray-50">
                                <span className="text-gray-500 font-medium block mb-1">Purchased Items</span>
                                <div className="bg-gray-50 p-3 rounded-lg text-xs font-semibold text-gray-800 leading-relaxed">
                                    {selectedTicket.item_summary || 'No line items recorded'}
                                </div>
                            </div>
                            <div className="flex justify-between py-1">
                                <span className="text-gray-500 font-medium">Subtotal</span>
                                <span className="font-semibold text-gray-800">{formatMoney(selectedTicket.subtotal)}</span>
                            </div>
                            <div className="flex justify-between py-1">
                                <span className="text-gray-500 font-medium">Tax (CGST + SGST)</span>
                                <span className="font-semibold text-gray-800">{formatMoney(selectedTicket.tax)}</span>
                            </div>
                            <div className="flex justify-between py-2 border-t border-gray-200 text-base font-extrabold text-gray-900">
                                <span>Grand Total</span>
                                <span className="text-emerald-600">{formatMoney(selectedTicket.grand_total)}</span>
                            </div>
                        </div>

                        <button
                            type="button"
                            onClick={() => setSelectedTicket(null)}
                            className="mt-6 w-full py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white font-bold rounded-lg text-sm transition-colors cursor-pointer"
                        >
                            Close Details
                        </button>
                    </div>
                </div>
            )}
        </div>
    );
}
