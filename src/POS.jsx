import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import Receipt from './Receipt';
import Cart from './components/Cart';
import TableGrid from './components/TableGrid';
import SplitPaymentModal from './components/SplitPaymentModal';
import StaffAuditModal from './components/StaffAuditModal';
import TaxSettingsModal from './components/TaxSettingsModal';
import ThreeDotSettingsModal from './components/ThreeDotSettingsModal';
import { supabase } from './supabaseClient';
import { getNextDailyTicket, formatDisplayTicketNumber } from './utils/ticketSequence';
import { getTaxSettingsSync, loadTaxSettings, calculateBillTotals } from './utils/taxSettings';
import {
    getProfileSettingsSync,
    loadProfileSettings,
    getPrinterSettingsSync,
    loadPrinterSettings
} from './utils/restaurantSettings';
import { logAuditEvent } from './utils/authService';

const DEFAULT_CATEGORIES = ["All", "Starters", "Main Course", "Biryanis", "Breads", "Beverages", "Desserts"];

const ipcRenderer = typeof window !== 'undefined' && window.require ? window.require('electron').ipcRenderer : null;

export default function POS({
    onNavigate,
    currentUser,
    activeTicketId: propActiveTicketId,
    setActiveTicketId: propSetActiveTicketId,
    restaurantId: propRestaurantId,
    restaurantName: propRestaurantName,
    restaurantAddress: propRestaurantAddress,
    restaurantPhone: propRestaurantPhone,
    licenseInfo = null,
    onLicenseRefresh
}) {
    const effectiveRestaurantId = propRestaurantId || localStorage.getItem('dine360_restaurant_id') || '';
    const isManager = currentUser?.role === 'manager';

    const [profileSettings, setProfileSettings] = useState(() => getProfileSettingsSync(effectiveRestaurantId));
    const [printerSettings, setPrinterSettings] = useState(() => getPrinterSettingsSync(effectiveRestaurantId));
    const effectiveRestaurantName = profileSettings?.restaurantName || propRestaurantName || localStorage.getItem('dine360_restaurant_name') || 'Dine360 POS';
    const effectiveRestaurantAddress = [profileSettings?.branch, profileSettings?.address].filter(Boolean).join(', ') || propRestaurantAddress || [localStorage.getItem('dine360_branch'), localStorage.getItem('dine360_location')].filter(Boolean).join(', ') || '';
    const effectiveRestaurantPhone = profileSettings?.phone || propRestaurantPhone || localStorage.getItem('dine360_phone') || '';

    const draftStorageKey = effectiveRestaurantId ? `dine360_pos_draft_${effectiveRestaurantId}` : 'dine360_pos_draft_default';
    const initialDraft = (() => {
        try {
            const raw = sessionStorage.getItem(draftStorageKey);
            return raw ? JSON.parse(raw) : null;
        } catch {
            return null;
        }
    })();

    const [menuItems, setMenuItems] = useState([]);
    const [isMenuLoading, setIsMenuLoading] = useState(true);
    const [view, setView] = useState(initialDraft?.view || "menu"); // "menu" | "dine-in"
    const [activeCategory, setActiveCategory] = useState("All");
    const [searchQuery, setSearchQuery] = useState("");
    const searchInputRef = useRef(null);

    // Sidebar drawer state & centralized settings modals
    const [isSidebarOpen, setIsSidebarOpen] = useState(false);
    const [showThreeDotModal, setShowThreeDotModal] = useState(false);
    const [threeDotInitialTab, setThreeDotInitialTab] = useState('profile');
    const [showStaffAuditModal, setShowStaffAuditModal] = useState(false);
    const [showTaxModal, setShowTaxModal] = useState(false);
    const [taxSettings, setTaxSettings] = useState(() => getTaxSettingsSync(effectiveRestaurantId));
    const [lastSyncTime, setLastSyncTime] = useState(null);
    const [lastErrorMsg, setLastErrorMsg] = useState('');
    const [isOnline, setIsOnline] = useState(() => (typeof navigator !== 'undefined' ? navigator.onLine : true));
    const [pendingSyncCount, setPendingSyncCount] = useState(0);
    const [lastSyncError, setLastSyncError] = useState('');
    const [isManualSyncing, setIsManualSyncing] = useState(false);

    // Tables dynamically loaded from Supabase for effectiveRestaurantId
    const [tables, setTables] = useState(() => {
        // Seed from cache so table counters don't flash 0 before first sync
        try {
            const cached = JSON.parse(localStorage.getItem(`dine360_tables_cache_${effectiveRestaurantId}`) || 'null');
            return Array.isArray(cached) ? cached : [];
        } catch { return []; }
    });
    const menuItemsRef = useRef([]);
    useEffect(() => {
        menuItemsRef.current = menuItems;
    }, [menuItems]);

    const [orderType, setOrderType] = useState(initialDraft?.orderType || "Dine-In");
    const [selectedTable, setSelectedTable] = useState(initialDraft?.selectedTable || null);
    const [captain, setCaptain] = useState(currentUser?.name || "Staff"); // Manager/Cashier only: no captain selection
    useEffect(() => { if (currentUser?.name) setCaptain(currentUser.name); }, [currentUser?.name]);
    const [lockedTables, setLockedTables] = useState({}); // tableId -> boolean
    const lockedTablesRef = useRef({});
    useEffect(() => {
        lockedTablesRef.current = lockedTables;
    }, [lockedTables]);

    useEffect(() => {
        loadTaxSettings(effectiveRestaurantId).then(loaded => {
            if (loaded) setTaxSettings(loaded);
        });
        loadProfileSettings(effectiveRestaurantId).then(loaded => {
            if (loaded) setProfileSettings(loaded);
        });
        loadPrinterSettings(effectiveRestaurantId).then(loaded => {
            if (loaded) setPrinterSettings(loaded);
        });
    }, [effectiveRestaurantId]);

    const [internalActiveTicketId, setInternalActiveTicketId] = useState(null);
    const activeTicketId = propActiveTicketId !== undefined && propActiveTicketId !== null ? propActiveTicketId : internalActiveTicketId;
    const setActiveTicketId = (id) => {
        if (propSetActiveTicketId) propSetActiveTicketId(id);
        setInternalActiveTicketId(id);
    };

    const [refreshGridTrigger, setRefreshGridTrigger] = useState(0);
    const [quickCart, setQuickCart] = useState(Array.isArray(initialDraft?.quickCart) ? initialDraft.quickCart : []);
    const [tableCarts, setTableCarts] = useState(initialDraft?.tableCarts && typeof initialDraft.tableCarts === 'object' ? initialDraft.tableCarts : {});

    useEffect(() => {
        try {
            sessionStorage.setItem(draftStorageKey, JSON.stringify({
                view,
                orderType,
                selectedTable,
                quickCart,
                tableCarts
            }));
        } catch { }
    }, [draftStorageKey, view, orderType, selectedTable, quickCart, tableCarts]);
    const [deliveryPreOrders, setDeliveryPreOrders] = useState([]);
    const [activeDeliveryOrderId, setActiveDeliveryOrderId] = useState(null);
    const [completedTicket, setCompletedTicket] = useState(null);
    const [printPreviewTicket, setPrintPreviewTicket] = useState(null);
    const [printers, setPrinters] = useState([]);
    const [selectedPrinter, setSelectedPrinter] = useState('');
    const [printStatus, setPrintStatus] = useState(null);
    const [liveOrderNotification, setLiveOrderNotification] = useState(null);

    // Audio chime generator: Plays /ding.wav with HTML5 Audio and Web Audio API fallback
    const playOrderChime = useCallback(() => {
        // 1. Primary: Direct HTML5 Audio element with static /ding.wav
        try {
            const ding = new Audio('/ding.wav');
            ding.volume = 1.0;
            const p = ding.play();
            if (p !== undefined) {
                p.catch(e => console.warn('HTML5 Audio play warning:', e));
            }
        } catch (e) {
            console.warn('Audio tag error:', e);
        }

        // 2. Secondary: Web Audio API Oscillator synthesizer
        try {
            const AudioCtx = window.AudioContext || window.webkitAudioContext;
            if (AudioCtx) {
                const ctx = window.__dine360AudioCtx || new AudioCtx();
                window.__dine360AudioCtx = ctx;

                const runOscillators = () => {
                    const now = ctx.currentTime;
                    const osc1 = ctx.createOscillator();
                    const gain1 = ctx.createGain();
                    osc1.type = 'sine';
                    osc1.frequency.setValueAtTime(587.33, now);
                    gain1.gain.setValueAtTime(0.7, now);
                    gain1.gain.exponentialRampToValueAtTime(0.001, now + 0.35);
                    osc1.connect(gain1);
                    gain1.connect(ctx.destination);
                    osc1.start(now);
                    osc1.stop(now + 0.35);

                    const osc2 = ctx.createOscillator();
                    const gain2 = ctx.createGain();
                    osc2.type = 'sine';
                    osc2.frequency.setValueAtTime(880, now + 0.16);
                    gain2.gain.setValueAtTime(0.8, now + 0.16);
                    gain2.gain.exponentialRampToValueAtTime(0.001, now + 0.75);
                    osc2.connect(gain2);
                    gain2.connect(ctx.destination);
                    osc2.start(now + 0.16);
                    osc2.stop(now + 0.75);
                };

                if (ctx.state === 'suspended') {
                    ctx.resume().then(runOscillators).catch(runOscillators);
                } else {
                    runOscillators();
                }
            }
        } catch (e) {
            console.warn('Web Audio error:', e);
        }
    }, []);

    // Pre-unlock AudioContext on first user interaction
    useEffect(() => {
        const unlock = () => {
            try {
                const AudioCtx = window.AudioContext || window.webkitAudioContext;
                if (AudioCtx) {
                    if (!window.__dine360AudioCtx) {
                        window.__dine360AudioCtx = new AudioCtx();
                    }
                    if (window.__dine360AudioCtx.state === 'suspended') {
                        window.__dine360AudioCtx.resume();
                    }
                }
            } catch (e) {}
        };
        window.addEventListener('click', unlock, { once: true });
        window.addEventListener('keydown', unlock, { once: true });
        return () => {
            window.removeEventListener('click', unlock);
            window.removeEventListener('keydown', unlock);
        };
    }, []);

    // Split Billing / Multi-Tender Modal State
    const [splitModalOpen, setSplitModalOpen] = useState(false);
    const [splitModalData, setSplitModalData] = useState(null);

    // Real-time Live Clock
    const [currentTime, setCurrentTime] = useState(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
    useEffect(() => {
        const interval = setInterval(() => {
            setCurrentTime(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
        }, 10000);
        return () => clearInterval(interval);
    }, []);

    useEffect(() => {
        let isMounted = true;
        async function fetchPrinters() {
            if (ipcRenderer && ipcRenderer.invoke) {
                try {
                    const list = await ipcRenderer.invoke('get-printers');
                    if (isMounted && Array.isArray(list)) setPrinters(list);
                } catch (err) {
                    console.error('Failed to get printers:', err);
                }
            } else if (window.electronAPI && window.electronAPI.getPrinters) {
                try {
                    const list = await window.electronAPI.getPrinters();
                    if (isMounted && Array.isArray(list)) setPrinters(list);
                } catch (err) {
                    console.error('Failed to get printers:', err);
                }
            }
        }
        fetchPrinters();
        return () => { isMounted = false; };
    }, []);

    // Wait until receipt state has actually rendered before triggering print,
    // otherwise auto-print captures a blank / previous receipt.
    const waitForReceiptRender = () => new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 80)));
    });

    const handlePrintReceipt = async () => {
        setPrintStatus('Sending to Printer...');
        const targetPrinter = printerSettings?.billPrinter || selectedPrinter || undefined;
        const copies = Math.max(1, Math.min(5, Number(printerSettings?.copies || 1)));
        try {
            let result = null;
            for (let c = 0; c < copies; c++) {
                if (ipcRenderer && ipcRenderer.invoke) {
                    result = await ipcRenderer.invoke('print-receipt', targetPrinter);
                } else if (window.electronAPI && window.electronAPI.printReceipt) {
                    result = await window.electronAPI.printReceipt(targetPrinter);
                } else {
                    window.print();
                    result = { success: true, silent: false };
                }
            }

            if (result && result.success) {
                const msg = result.silent === false ? 'Opened System Print Dialog' : 'Printed Successfully!';
                setPrintStatus(msg);
                setTimeout(() => setPrintStatus(null), 3500);
            } else {
                setLastErrorMsg(result?.error || 'Print failed');
                setPrintStatus(`Print Failed: ${result?.error || 'No thermal printer connected'}`);
            }
        } catch (err) {
            console.error('Printing error:', err);
            setLastErrorMsg(err.message || 'Print error');
            setPrintStatus(`Print Error: ${err.message || 'Printer unreachable'}`);
        }
    };

    const applySyncStatus = useCallback((res) => {
        if (!res || typeof res.pendingCount !== 'number') return;
        setPendingSyncCount(res.pendingCount);
        if (res.lastSyncTime) setLastSyncTime(res.lastSyncTime);
        const errText = res.lastSyncError || res.lastError || res.error || '';
        if (errText) setLastSyncError(String(errText));
        else if (res.pendingCount === 0) setLastSyncError('');
        else if (res.success === false) setLastSyncError('Cloud sync failed. Owner email login may be needed.');
    }, []);

    const refreshSyncStatus = useCallback(async () => {
        try {
            let res = null;
            if (ipcRenderer?.invoke) res = await ipcRenderer.invoke('get-sync-status');
            else if (window.electronAPI?.getSyncStatus) res = await window.electronAPI.getSyncStatus();
            applySyncStatus(res);
        } catch (err) { setLastSyncError(err?.message || 'Could not read sync status.'); }
    }, [applySyncStatus]);

    const handleTriggerCloudSync = useCallback(async () => {
        if (!navigator.onLine) return;
        setIsManualSyncing(true);
        try {
            let res = null;
            if (ipcRenderer?.invoke) res = await ipcRenderer.invoke('trigger-cloud-sync');
            else if (window.electronAPI?.triggerCloudSync) res = await window.electronAPI.triggerCloudSync();
            applySyncStatus(res);
            if (res && typeof res.pendingCount === 'number' && res.pendingCount > 0 && !(res.lastSyncError || res.lastError || res.error)) {
                setLastSyncError('Cloud sync did not finish. Owner email login may be needed, or check internet.');
            }
        } catch (err) {
            console.warn('Manual/auto cloud sync warning:', err);
            setLastSyncError(err?.message || 'Cloud sync failed.');
        } finally {
            setIsManualSyncing(false);
        }
    }, [applySyncStatus]);

    useEffect(() => {
        refreshSyncStatus();
        const onNetOnline = () => {
            setIsOnline(true);
            handleTriggerCloudSync();
        };
        const onNetOffline = () => setIsOnline(false);
        window.addEventListener('online', onNetOnline);
        window.addEventListener('offline', onNetOffline);

        let unlistenSync = null;
        if (ipcRenderer?.on) {
            const h = (event, status) => applySyncStatus(status);
            ipcRenderer.on('sync-status-updated', h);
            unlistenSync = () => ipcRenderer.removeListener('sync-status-updated', h);
        } else if (window.electronAPI?.onSyncStatusUpdated) {
            unlistenSync = window.electronAPI.onSyncStatusUpdated((status) => applySyncStatus(status));
        }

        return () => {
            window.removeEventListener('online', onNetOnline);
            window.removeEventListener('offline', onNetOffline);
            if (unlistenSync) unlistenSync();
        };
    }, [refreshSyncStatus, handleTriggerCloudSync, applySyncStatus]);

    // 100% Dynamic Supabase Inventory Fetcher (Scoped by restaurant_id) with Local SQLite Fallback
    const fetchInventoryFromCloud = useCallback(async () => {
        if (effectiveRestaurantId && navigator.onLine) {
            try {
                const { data, error } = await supabase
                    .from('inventory')
                    .select('*')
                    .eq('restaurant_id', effectiveRestaurantId)
                    .eq('is_active', true)
                    .order('name', { ascending: true });

                if (!error && data) {
                    const mapped = data.map(i => ({
                        ...i,
                        id: i.item_id || i.id,
                        item_id: i.item_id || i.id,
                        price: Number(i.price) || 0,
                        is_active: true
                    }));
                    if (mapped.length > 0) {
                        setMenuItems(mapped);
                        setIsMenuLoading(false);
                        // Cache active menu items in SQLite so offline billing works seamlessly
                        if (ipcRenderer?.invoke) {
                            ipcRenderer.invoke('cache-cloud-inventory', { restaurantId: effectiveRestaurantId, items: mapped }).catch(() => { });
                        } else if (window.electronAPI?.cacheCloudInventory) {
                            window.electronAPI.cacheCloudInventory({ restaurantId: effectiveRestaurantId, items: mapped }).catch(() => { });
                        }
                        return;
                    }
                    // Cloud menu is empty: fall through to the local SQLite menu below.
                }
            } catch (err) {
                console.warn('Error fetching inventory from Supabase:', err);
            }
        }

        // Offline fallback to local Electron SQLite (filter active items only)
        const filterActiveLocal = (rows = []) =>
            rows
                .filter(i => i.is_active !== false && i.is_active !== 0)
                .map(i => ({ ...i, id: i.item_id || i.id, item_id: i.item_id || i.id, price: Number(i.price) || 0 }));

        if (ipcRenderer) {
            ipcRenderer.once('get-inventory-response', (event, response) => {
                if (response && response.success) {
                    setMenuItems(filterActiveLocal(response.items || []));
                }
                setIsMenuLoading(false);
            });
            ipcRenderer.send('get-inventory');
        } else if (window.electronAPI?.getInventory) {
            const cleanup = window.electronAPI.onGetInventoryResponse((res) => {
                if (cleanup) cleanup();
                if (res && res.success) {
                    setMenuItems(filterActiveLocal(res.items || []));
                }
                setIsMenuLoading(false);
            });
            window.electronAPI.getInventory();
        } else {
            setMenuItems([]);
            setIsMenuLoading(false);
        }
    }, [effectiveRestaurantId]);

    // Initial mount & Scoped Supabase Realtime Listener for instant menu sync
    useEffect(() => {
        fetchInventoryFromCloud();
        if (!effectiveRestaurantId) return;

        const invChannel = supabase
            .channel(`pos-inventory-sync-${effectiveRestaurantId}`)
            .on('postgres_changes', {
                event: '*',
                schema: 'public',
                table: 'inventory',
                filter: `restaurant_id=eq.${effectiveRestaurantId}`
            }, () => {
                fetchInventoryFromCloud();
            })
            .subscribe();

        return () => {
            supabase.removeChannel(invChannel);
        };
    }, [fetchInventoryFromCloud, effectiveRestaurantId]);

    // Tracks processed order IDs to avoid duplicate chimes and QR-synced tables
    const acknowledgedOrdersRef = useRef(new Set());
    const isFirstSyncRef = useRef(true);
    const kotSentTablesRef = useRef(new Set());
    const qrSyncedTablesRef = useRef(new Set());

    // Scoped Realtime & Polling Sync between Supabase restaurant_orders and POS Table Carts
    const syncTablesAndOrders = useCallback(async () => {
        if (!effectiveRestaurantId) return;
        const tableCacheKey = `dine360_tables_cache_${effectiveRestaurantId}`;

        // Offline resilience: restore cached table layout so billing continues uninterrupted
        if (!navigator.onLine) {
            try {
                const cachedRaw = localStorage.getItem(tableCacheKey);
                if (cachedRaw) {
                    const cached = JSON.parse(cachedRaw);
                    if (Array.isArray(cached) && cached.length > 0) {
                        setTables(prev => prev.length > 0 ? prev : cached);
                    }
                }
            } catch { }
            return;
        }

        try {
            // 1. Fetch tables definition strictly for this restaurant
            const { data: dbTables, error: tErr } = await supabase
                .from('restaurant_tables')
                .select('*')
                .eq('restaurant_id', effectiveRestaurantId)
                .eq('is_active', true)
                .order('created_at', { ascending: true });

            if (tErr) console.warn('Error fetching tables:', tErr);

            // 2. Fetch active live orders strictly for this restaurant
            const { data: pendingOrders, error: oErr } = await supabase
                .from('restaurant_orders')
                .select('*')
                .eq('restaurant_id', effectiveRestaurantId)
                .in('status', ['Pending', 'pending', 'Placed', 'Accepted', 'Confirmed', 'Preparing', 'Ready', 'KOT_Printed', 'kot_printed'])
                .order('created_at', { ascending: true });

            if (oErr) console.warn('Error fetching pending orders:', oErr);

            const activeTables = [...(dbTables || [])].sort((a, b) =>
                (a.table_name || '').localeCompare(b.table_name || '', undefined, { numeric: true })
            );

            // Helper: verify incoming QR/Website order prices against local/cloud POS inventory (never trust client phone total blindly)
            const invList = menuItemsRef.current || [];
            const resolveVerifiedItem = (item) => {
                const matchedInv = invList.find(m =>
                    (item.item_id && String(m.item_id) === String(item.item_id)) ||
                    (item.id && String(m.id) === String(item.id)) ||
                    (item.name && String(m.name || '').trim().toLowerCase() === String(item.name || '').trim().toLowerCase())
                );
                const verifiedPrice = matchedInv ? Number(matchedInv.price) : Number(item.price || 0);
                return {
                    price: verifiedPrice,
                    name: matchedInv?.name || item.name || 'Item',
                    category: matchedInv?.category || item.category || 'General'
                };
            };

            // 3. Map orders to tables (Dine-In) and deliveryPreOrders (Takeaway / Delivery pre-orders)
            const newTableCarts = {};
            const newTableLocks = {};
            const tableBills = {};
            const tableOrderTimes = {}; // tableId -> earliest pending order created_at (table timer start)
            const newDeliveryPreOrders = [];
            let newlyArrivedOrder = null;

            (pendingOrders || []).forEach(order => {
                let rawItems = order.items;
                if (typeof rawItems === 'string') {
                    try { rawItems = JSON.parse(rawItems); } catch { rawItems = []; }
                }

                const oType = String(order.order_type || 'Dine-In').trim().toLowerCase();
                const isPreOrder = oType === 'takeaway' || oType === 'website' || oType === 'delivery' || !order.table_id;

                if (isPreOrder) {
                    const parsedItems = (rawItems || []).map((item, idx) => {
                        const verified = resolveVerifiedItem(item);
                        return {
                            id: item.id || item.item_id || `${order.id}_${idx + 1}`,
                            item_id: item.item_id || item.id,
                            name: verified.name,
                            price: verified.price,
                            qty: Number(item.qty || item.quantity || 1),
                            category: verified.category,
                            kot_printed: Number(item.kot_printed) === 1 ? 1 : 0
                        };
                    });

                    if (!acknowledgedOrdersRef.current.has(order.id)) {
                        acknowledgedOrdersRef.current.add(order.id);
                        if (!isFirstSyncRef.current) {
                            newlyArrivedOrder = { ...order, _isDeliveryPreOrder: true };
                        }
                    }

                    const allKotPrinted = parsedItems.length > 0 && parsedItems.every(i => i.kot_printed === 1);
                    const verifiedTotal = calculateBillTotals(parsedItems, taxSettings).grandTotal;
                    const fallbackCode = `TK-${String(order.id || '').replace(/-/g, '').slice(-4).toUpperCase() || '0000'}`;
                    newDeliveryPreOrders.push({
                        id: order.id,
                        pickup_code: order.pickup_code || fallbackCode,
                        customer_name: order.customer_name || null,
                        customer_phone: order.customer_phone || null,
                        table_name: order.table_name || 'Takeaway Pre-Order',
                        order_type: order.order_type || 'Takeaway',
                        items: parsedItems,
                        total_amount: verifiedTotal || Math.round(Number(order.total_amount) || 0),
                        status: order.status || 'Placed',
                        created_at: order.created_at,
                        isKotPrinted: allKotPrinted || order.status === 'Preparing' || order.status === 'Ready'
                    });
                    return;
                }

                const targetTableNum = String(order.table_id || order.table_name || '').trim();
                const matched = activeTables.find(t =>
                    String(t.id).trim() === targetTableNum ||
                    String(t.table_name || '').toLowerCase() === targetTableNum.toLowerCase() ||
                    String(t.table_name || '').replace(/\D+/g, '') === targetTableNum.replace(/\D+/g, '')
                ) || activeTables[0];

                const tId = matched ? matched.id : targetTableNum;
                if (!tId) return;

                const isTableAlreadySentKOT = kotSentTablesRef.current.has(String(tId)) ||
                                              kotSentTablesRef.current.has(String(targetTableNum)) ||
                                              (matched && kotSentTablesRef.current.has(String(matched.table_name)));

                if (!acknowledgedOrdersRef.current.has(order.id)) {
                    acknowledgedOrdersRef.current.add(order.id);
                    if (!isFirstSyncRef.current) {
                        newlyArrivedOrder = order;
                    }
                }

                if (order.created_at && (!tableOrderTimes[tId] || order.created_at < tableOrderTimes[tId])) {
                    tableOrderTimes[tId] = order.created_at;
                }
                if (!newTableCarts[tId]) newTableCarts[tId] = [];
                qrSyncedTablesRef.current.add(String(tId));

                (rawItems || []).forEach((item, idx) => {
                    const verified = resolveVerifiedItem(item);
                    const name = verified.name;
                    const price = verified.price;
                    const qty = Number(item.qty || item.quantity || 1);
                    const isItemKotPrinted = (Number(item.kot_printed) === 1 || isTableAlreadySentKOT) ? 1 : 0;

                    const existing = newTableCarts[tId].find(i => i.name === name && i.price === price && i.kot_printed === isItemKotPrinted);
                    if (existing) {
                        existing.qty += qty;
                    } else {
                        newTableCarts[tId].push({
                            id: item.id || item.item_id || `${tId}_${idx + 1}`,
                            item_id: item.item_id || item.id,
                            name,
                            price,
                            qty,
                            category: verified.category,
                            kot_printed: isItemKotPrinted
                        });
                    }
                });

                const bill = Math.round(calculateBillTotals(newTableCarts[tId], taxSettings).grandTotal);
                tableBills[tId] = bill; // cart already cumulative per table; adding again double-counts
                if (order.status === 'bill_printed') {
                    newTableLocks[tId] = true;
                }
            });

            isFirstSyncRef.current = false;
            setDeliveryPreOrders(newDeliveryPreOrders);
            setLastSyncTime(new Date().toISOString());

            // 4. Update formatted tables state (preserve Blue bill_printed across 4s polling!)
            const formattedTables = activeTables.map((t, index) => {
                const hasPending = Boolean(newTableCarts[t.id] && newTableCarts[t.id].length > 0);
                const isPrinted = Boolean(newTableLocks[t.id] || lockedTablesRef.current[t.id]);
                return {
                    id: t.id,
                    num: t.table_name || t.name || t.num || `T${index + 1}`,
                    cap: t.seating_capacity || t.cap || t.capacity || 4,
                    section: t.section || (index % 3 === 0 ? "AC Hall" : index % 4 === 0 ? "VIP Section" : "Main Dining"),
                    status: isPrinted ? 'bill_printed' : (hasPending ? 'occupied' : (t.status || 'empty').toLowerCase()),
                    bill: hasPending ? (tableBills[t.id] || 0) : 0,
                    // Timer starts when the order was placed, not when the table row was created
                    occupiedSince: hasPending ? (tableOrderTimes[t.id] || null) : null,
                    order_created_at: tableOrderTimes[t.id] || null,
                    created_at: hasPending && tableOrderTimes[t.id] ? tableOrderTimes[t.id] : t.created_at
                };
            });
            if (formattedTables.length > 0) {
                setTables(prev => formattedTables.map(ft => {
                    const p = prev.find(x => x.id === ft.id);
                    return {
                        ...ft,
                        occupiedSince: ft.status === 'empty' ? null : (ft.occupiedSince || p?.occupiedSince || null),
                        bill: ft.bill || (ft.status !== 'empty' ? (p?.bill || 0) : 0)
                    };
                }));
            } // empty fetch: keep previous tables instead of flashing counters to 0
            try {
                if (formattedTables.length > 0) {
                    localStorage.setItem(tableCacheKey, JSON.stringify(formattedTables));
                }
            } catch { }

            // 5. Merge QR carts & clear tables whose QR orders were completed
            setTableCarts(prev => {
                const merged = { ...prev };
                qrSyncedTablesRef.current.forEach(syncedId => {
                    if (!newTableCarts[syncedId]) {
                        delete merged[syncedId];
                        qrSyncedTablesRef.current.delete(syncedId);
                    }
                });
                Object.keys(newTableCarts).forEach(tId => {
                    merged[tId] = newTableCarts[tId];
                });
                return merged;
            });

            if (Object.keys(newTableLocks).length > 0) {
                setLockedTables(prev => ({ ...prev, ...newTableLocks }));
            }

            // 6. Notify staff if a brand-new QR or Takeaway Pre-Order arrived
            if (newlyArrivedOrder) {
                playOrderChime();
                let itemsList = newlyArrivedOrder.items;
                if (typeof itemsList === 'string') {
                    try { itemsList = JSON.parse(itemsList); } catch { itemsList = []; }
                }
                const itemsCount = (itemsList || []).reduce((sum, item) => sum + (Number(item.qty || item.quantity || 1)), 0);
                const amount = Math.round(Number(newlyArrivedOrder.total_amount) || 0);
                const timeStr = new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' });

                if (newlyArrivedOrder._isDeliveryPreOrder) {
                    setLiveOrderNotification({
                        isDeliveryPreOrder: true,
                        orderId: newlyArrivedOrder.id,
                        tableNum: newlyArrivedOrder.customer_name || newlyArrivedOrder.table_name || 'Takeaway Pre-Order',
                        itemsCount,
                        amount,
                        items: itemsList,
                        time: timeStr
                    });
                } else {
                    const targetTableNum = String(newlyArrivedOrder.table_id || newlyArrivedOrder.table_name || '').trim();
                    const matched = activeTables.find(t =>
                        String(t.id).trim() === targetTableNum ||
                        String(t.table_name || '').toLowerCase() === targetTableNum.toLowerCase()
                    );
                    setLiveOrderNotification({
                        isDeliveryPreOrder: false,
                        tableId: matched ? matched.id : targetTableNum,
                        tableNum: matched ? (matched.table_name || 'Table') : (newlyArrivedOrder.table_name && !/^[0-9a-f-]{36}$/i.test(newlyArrivedOrder.table_name) ? newlyArrivedOrder.table_name : 'Table'),
                        itemsCount,
                        amount,
                        items: itemsList,
                        time: timeStr
                    });
                }
            }
        } catch (err) {
            console.error('Error in syncTablesAndOrders:', err);
        }
    }, [effectiveRestaurantId, playOrderChime, taxSettings]);

    // Trigger sync on mount, refreshGridTrigger, and 4-second polling failsafe
    useEffect(() => {
        syncTablesAndOrders();
    }, [syncTablesAndOrders, refreshGridTrigger]);

    useEffect(() => {
        const pollInterval = setInterval(() => {
            syncTablesAndOrders();
        }, 4000);
        return () => clearInterval(pollInterval);
    }, [syncTablesAndOrders]);

    // Scoped Persistent Realtime listener strictly for effectiveRestaurantId
    useEffect(() => {
        if (!effectiveRestaurantId) return;

        const primaryChannel = supabase
            .channel(`pos-realtime-orders-${effectiveRestaurantId}`)
            .on('postgres_changes', {
                event: 'INSERT',
                schema: 'public',
                table: 'restaurant_orders',
                filter: `restaurant_id=eq.${effectiveRestaurantId}`
            }, () => {
                playOrderChime();
                syncTablesAndOrders();
            })
            .subscribe((status, err) => {
                if (err) console.warn('Primary Supabase realtime status:', status, err);
            });

        return () => {
            supabase.removeChannel(primaryChannel);
        };
    }, [effectiveRestaurantId, syncTablesAndOrders, playOrderChime]);

    const isCurrentTableLocked = Boolean(selectedTable && lockedTables[selectedTable]);
    const cart = orderType === 'Dine-In' ? (selectedTable ? (tableCarts[selectedTable] || []) : []) : quickCart;

    // Never show a raw table UUID in headers/toasts/receipts: table name only.
    const isUuidLike = (v) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v || '').trim());
    const tableDisplayName = (tableObj, fallbackId) => {
        const matched = (tableObj && tableObj.num) ? tableObj : tables.find(t => t.id === (tableObj?.id || fallbackId));
        const num = matched?.num;
        return num && !isUuidLike(num) ? String(num) : 'Table';
    };

    // Physical Keyboard Shortcuts (F2: Dine-in, F3: Takeaway, F4: Print KOT, Spacebar: Search)
    useEffect(() => {
        const handleKeyDown = (e) => {
            // Spacebar: Focus search input (unless currently typing in an input/textarea)
            if (e.code === 'Space' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) {
                e.preventDefault();
                if (searchInputRef.current) {
                    searchInputRef.current.focus();
                }
                return;
            }

            if (e.key === 'F2') {
                e.preventDefault();
                setView("dine-in");
                setOrderType("Dine-In");
            } else if (e.key === 'F3') {
                e.preventDefault();
                setView("menu");
                setOrderType("Takeaway");
            } else if (e.key === 'Escape') {
                setIsSidebarOpen(false);
                setSplitModalOpen(false);
                if (searchInputRef.current && document.activeElement === searchInputRef.current) {
                    searchInputRef.current.blur();
                    setSearchQuery("");
                }
            }
        };

        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, []);

    const handleSetOrderType = (type) => {
        setOrderType(type);
        if (type !== 'Dine-In') {
            setView('menu');
            setSelectedTable(null);
        }
    };

    // Global Hardware Barcode / QR Scanner Gun Listener
    useEffect(() => {
        let scannerBuffer = '';
        let lastScanKeyTime = Date.now();

        const handleBarcodeScanner = (e) => {
            const targetTag = e.target?.tagName?.toLowerCase();
            if (targetTag === 'input' || targetTag === 'textarea' || targetTag === 'select') {
                return;
            }

            const now = Date.now();
            if (now - lastScanKeyTime > 150) {
                scannerBuffer = '';
            }
            lastScanKeyTime = now;

            if (e.key === 'Enter') {
                if (scannerBuffer.length >= 2) {
                    e.preventDefault();
                    const code = scannerBuffer.trim().toLowerCase();
                    scannerBuffer = '';

                    // Find item by ID, item_id, barcode, or exact name
                    const matchedItem = menuItems.find(item =>
                        String(item.id).toLowerCase() === code ||
                        String(item.item_id).toLowerCase() === code ||
                        String(item.barcode || '').toLowerCase() === code ||
                        item.name.toLowerCase() === code
                    );

                    if (matchedItem) {
                        addToCart(matchedItem);
                        setPrintStatus(`🎯 Scanned & Added: ${matchedItem.name}`);
                        setTimeout(() => setPrintStatus(null), 3000);
                    } else {
                        setPrintStatus(`⚠️ Scanned Code "${code}" not found in Menu!`);
                        setTimeout(() => setPrintStatus(null), 3500);
                    }
                }
            } else if (e.key && e.key.length === 1) {
                scannerBuffer += e.key;
            }
        };

        window.addEventListener('keydown', handleBarcodeScanner);
        return () => window.removeEventListener('keydown', handleBarcodeScanner);
    }, [menuItems, selectedTable, orderType, isCurrentTableLocked, tableCarts]);

    const addToCart = (item) => {
        if (orderType === 'Dine-In') {
            if (!selectedTable) {
                alert("Please select a table from the Floor Plan first!");
                setView("dine-in");
                return;
            }

            if (isCurrentTableLocked) {
                alert(`Table is currently locked because the bill was already printed. Unlock table to add more items.`);
                return;
            }

            const currentCart = tableCarts[selectedTable] || [];
            const unprintedIndex = currentCart.findIndex(c => c.id === item.id && (!c.kot_printed || c.kot_printed === 0));

            let newCart;
            if (unprintedIndex >= 0) {
                newCart = currentCart.map((c, idx) =>
                    idx === unprintedIndex ? { ...c, qty: c.qty + 1 } : c
                );
            } else {
                newCart = [
                    ...currentCart,
                    {
                        ...item,
                        qty: 1,
                        kot_printed: 0,
                        cartKey: `${item.id}-0-${currentCart.length}`
                    }
                ];
            }

            setTableCarts(prev => ({ ...prev, [selectedTable]: newCart }));

            const tot = calculateBillTotals(newCart, taxSettings).grandTotal;
            setTables(prev => prev.map(t => t.id === selectedTable ? { ...t, status: 'occupied', bill: tot, occupiedSince: t.occupiedSince || new Date().toISOString() } : t));
        } else {
            const existing = quickCart.find(c => c.id === item.id && (!c.kot_printed || c.kot_printed === 0));
            if (existing) {
                setQuickCart(quickCart.map(c => c === existing ? { ...c, qty: c.qty + 1 } : c));
            } else {
                setQuickCart([...quickCart, { ...item, qty: 1, kot_printed: 0 }]);
            }
        }
    };

    const updateQty = (targetItemOrId, delta, targetIndex) => {
        // Qty change on an already-sent (kot_printed) line must not silently
        // rewrite kitchen history: the delta becomes a NEW unsent line
        // (extra qty, or a negative cancellation line) so a fresh KOT is needed.
        const applyQtyDelta = (currentCart) => {
            let idx = (typeof targetIndex === 'number') ? targetIndex : -1;
            if (idx < 0 || !currentCart[idx]) {
                const targetId = typeof targetItemOrId === 'object' ? targetItemOrId?.id : targetItemOrId;
                idx = currentCart.findIndex(c => c === targetItemOrId || (targetItemOrId?.cartKey && c.cartKey === targetItemOrId.cartKey));
                if (idx < 0) idx = currentCart.findIndex(c => c.id === targetId);
            }
            if (idx < 0 || !currentCart[idx] || !delta) return currentCart;
            const line = currentCart[idx];
            if (!line.kot_printed || Number(line.kot_printed) === 0) {
                return currentCart
                    .map((c, i) => i === idx ? { ...c, qty: c.qty + delta } : c)
                    .filter(c => c.qty !== 0);
            }
            // Sent line: keep it untouched, record only the delta as unsent.
            let next = [...currentCart];
            if (delta > 0) {
                const unsentIdx = next.findIndex(c => c.id === line.id && (!c.kot_printed || Number(c.kot_printed) === 0) && c.qty > 0);
                if (unsentIdx >= 0) {
                    next[unsentIdx] = { ...next[unsentIdx], qty: next[unsentIdx].qty + delta };
                } else {
                    next.push({ ...line, qty: delta, kot_printed: 0, is_delta: true, cartKey: `${line.id}-delta-${Date.now()}` });
                }
            } else {
                let remaining = Math.min(-delta, next.filter(c => c.id === line.id).reduce((sum, c) => sum + c.qty, 0));
                if (remaining <= 0) return currentCart;
                const unsentIdx = next.findIndex(c => c.id === line.id && (!c.kot_printed || Number(c.kot_printed) === 0) && c.qty > 0);
                if (unsentIdx >= 0) {
                    const take = Math.min(remaining, next[unsentIdx].qty);
                    next[unsentIdx] = { ...next[unsentIdx], qty: next[unsentIdx].qty - take };
                    remaining -= take;
                }
                if (remaining > 0) {
                    const cancelIdx = next.findIndex(c => c.id === line.id && c.is_cancellation && (!c.kot_printed || Number(c.kot_printed) === 0));
                    if (cancelIdx >= 0) {
                        next[cancelIdx] = { ...next[cancelIdx], qty: next[cancelIdx].qty - remaining };
                    } else {
                        next.push({ ...line, qty: -remaining, kot_printed: 0, is_delta: true, is_cancellation: true, cartKey: `${line.id}-cancel-${Date.now()}` });
                    }
                }
                next = next.filter(c => c.qty !== 0);
            }
            setPrintStatus(`⚠️ Qty changed on sent KOT item "${line.name}" — new KOT needed for the change.`);
            setTimeout(() => setPrintStatus(null), 4000);
            return next;
        };

        if (orderType === 'Dine-In') {
            if (!selectedTable) return;
            if (isCurrentTableLocked) {
                alert("Table is locked. Unlock to modify items.");
                return;
            }
            const newCart = applyQtyDelta(tableCarts[selectedTable] || []);
            setTableCarts(prev => ({ ...prev, [selectedTable]: newCart }));
            const tot = calculateBillTotals(newCart, taxSettings).grandTotal;
            setTables(prev => prev.map(t => t.id === selectedTable ? {
                ...t,
                status: newCart.length > 0 ? (lockedTables[selectedTable] ? 'bill_printed' : 'occupied') : 'empty',
                bill: newCart.length > 0 ? tot : 0,
                occupiedSince: newCart.length > 0 ? (t.occupiedSince || new Date().toISOString()) : null
            } : t));
        } else {
            setQuickCart(applyQtyDelta(quickCart));
        }
    };

    const handleSelectTable = (tableId, openTicketObj, tableObj) => {
        setOrderType("Dine-In");
        setSelectedTable(tableId);

        if (openTicketObj) {
            setActiveTicketId(openTicketObj.ticket_id);
            const isTableSent = kotSentTablesRef.current.has(String(tableId)) || 
                                (tableObj && kotSentTablesRef.current.has(String(tableObj.num)));
            const fetchedItems = (openTicketObj.items || openTicketObj.cartItems || []).map(i => ({
                ...i,
                id: i.item_id || i.id,
                qty: i.qty || i.quantity || 1,
                kot_printed: (isTableSent || Number(i.kot_printed) === 1) ? 1 : 0
            }));
            setTableCarts(prev => ({ ...prev, [tableId]: fetchedItems }));

            const isBillPrinted = openTicketObj.status === 'bill_printed';
            setLockedTables(prev => ({ ...prev, [tableId]: isBillPrinted }));
            setTables(prev => prev.map(t => t.id === tableId ? {
                ...t,
                status: isBillPrinted ? 'bill_printed' : 'occupied',
                bill: openTicketObj.grand_total
            } : t));
        } else {
            setActiveTicketId(null);
            // Preserve existing table cart
            setTableCarts(prev => ({ ...prev, [tableId]: prev[tableId] || [] }));
            setLockedTables(prev => ({
                ...prev,
                [tableId]: false
            }));
        }

        // Direct ga menu view open avvali
        setView("menu");
    };

    const billTotals = calculateBillTotals(cart, taxSettings);
    const subtotal = billTotals.subtotal;
    const cgst = billTotals.cgst;
    const sgst = billTotals.sgst;
    const grandTotal = billTotals.grandTotal;

    const handleNewOrder = () => {
        if (completedTicket) {
            const targetTable = completedTicket.selectedTable;
            if (completedTicket.orderType === 'Dine-In') {
                setTableCarts(prev => ({ ...prev, [targetTable]: [] }));
                setTables(prev => prev.map(t => t.id === targetTable ? { ...t, status: 'empty', bill: 0 } : t));
                setLockedTables(prev => ({ ...prev, [targetTable]: false }));
                kotSentTablesRef.current.delete(String(targetTable));
                const matchedT = tables.find(t => t.id === targetTable || String(t.num) === String(targetTable));
                if (matchedT) {
                    kotSentTablesRef.current.delete(String(matchedT.id));
                    kotSentTablesRef.current.delete(String(matchedT.num));
                }
            } else {
                setQuickCart([]);
            }
        }
        setCompletedTicket(null);
        setActiveTicketId(null);
        setActiveDeliveryOrderId(null);
        setRefreshGridTrigger(prev => prev + 1);
    };

    // Pack / Print KOT for a Website Takeaway Pre-Order in the Delivery Queue
    const handlePackPreOrder = async (preOrder) => {
        if (!preOrder) return;
        const customerLabel = preOrder.customer_name
            ? `Takeaway - ${preOrder.customer_name}`
            : (preOrder.table_name || 'Takeaway');
        const itemsToPrint = (preOrder.items || []).map(i => ({ ...i }));

        // Print FIRST. Only mark kot_printed / Preparing after a successful
        // print, otherwise a failed/cancelled print loses the KOT forever.
        try {
            const kotPayload = {
                orderType: 'Takeaway',
                order_type: 'Takeaway',
                tableNumber: customerLabel,
                table_number: customerLabel,
                cartItems: itemsToPrint,
                items: itemsToPrint,
                kitchenPrinter: printerSettings?.kotPrinter || selectedPrinter || undefined,
                barPrinter: printerSettings?.kotPrinter || selectedPrinter || undefined,
                captain: captain || 'Pickup Counter',
                // No sequence cap: each Pack/reprint gets the next KOT number
                kotNumber: Number(preOrder.kot_count || preOrder.kotNumber || 0) + 1
            };
            const targetKotPrinter = printerSettings?.kotPrinter || selectedPrinter || undefined;
            let printResult = null;
            if (ipcRenderer && ipcRenderer.invoke) {
                printResult = await ipcRenderer.invoke('print-kot', kotPayload, targetKotPrinter);
            } else if (window.electronAPI?.printKot) {
                printResult = await window.electronAPI.printKot(kotPayload, targetKotPrinter);
            } else {
                throw new Error('No KOT printer available');
            }
            if (printResult && printResult.success === false) {
                throw new Error(printResult.error || 'KOT print failed or was cancelled');
            }
        } catch (err) {
            console.warn('Pre-order KOT print failed:', err);
            setLastErrorMsg(err.message || 'KOT print failed');
            setPrintStatus(`⚠️ KOT print failed for ${customerLabel}: ${err.message || 'printer unreachable'}. NOT marked Preparing — tap Pack again to retry.`);
            setTimeout(() => setPrintStatus(null), 6000);
            return;
        }

        const updatedItems = itemsToPrint.map(i => ({ ...i, kot_printed: 1 }));
        if (effectiveRestaurantId) {
            let { error } = await supabase
                .from('restaurant_orders')
                .update({
                    status: 'Preparing',
                    items: updatedItems,
                    updated_at: new Date().toISOString()
                })
                .eq('restaurant_id', effectiveRestaurantId)
                .eq('id', preOrder.id);

            if (error) {
                console.warn('Error marking takeaway pre-order packed:', error);
            }
        }

        setDeliveryPreOrders(prev => prev.map(o => o.id === preOrder.id ? { ...o, status: 'Preparing', items: updatedItems, isKotPrinted: true, kot_count: Number(o.kot_count || o.kotNumber || 0) + 1 } : o));
        if (activeDeliveryOrderId === preOrder.id) {
            setQuickCart(updatedItems);
        }
        setPrintStatus(`📦 ${customerLabel} KOT printed & marked Preparing!`);
        setTimeout(() => setPrintStatus(null), 4000);
    };

    // Update Takeaway Pre-Order status progression (Placed -> Accepted -> Preparing -> Ready)
    const handleUpdatePreOrderStatus = async (preOrder, nextStatus) => {
        if (!preOrder) return;
        setDeliveryPreOrders(prev => prev.map(o => o.id === preOrder.id ? { ...o, status: nextStatus } : o));
        if (effectiveRestaurantId) {
            const { error } = await supabase
                .from('restaurant_orders')
                .update({ status: nextStatus, updated_at: new Date().toISOString() })
                .eq('restaurant_id', effectiveRestaurantId)
                .eq('id', preOrder.id);

            if (error && error.code === '23514') {
                // Legacy CHECK constraint fallback if step6-architecture-security.sql hasn't been run yet
                const fallbackStatus = nextStatus === 'Accepted' ? 'Confirmed' : 'Preparing';
                await supabase
                    .from('restaurant_orders')
                    .update({ status: fallbackStatus, updated_at: new Date().toISOString() })
                    .eq('restaurant_id', effectiveRestaurantId)
                    .eq('id', preOrder.id);
            }
        }
        setPrintStatus(`🔔 ${preOrder.pickup_code || preOrder.customer_name || 'Pre-Order'} marked ${nextStatus}!`);
        setTimeout(() => setPrintStatus(null), 3000);
    };

    // Load & Open Settle Modal for a Website Takeaway Pre-Order
    const handleSettlePreOrder = (preOrder) => {
        if (!preOrder || !preOrder.items || preOrder.items.length === 0) return;
        const loadedItems = preOrder.items.map(i => ({ ...i }));
        setOrderType('Delivery');
        setSelectedTable(null);
        setActiveDeliveryOrderId(preOrder.id);

        const preOrderTotals = calculateBillTotals(loadedItems, taxSettings);
        const s = preOrderTotals.subtotal;
        const c = preOrderTotals.cgst;
        const g = preOrderTotals.sgst;
        const tot = preOrderTotals.grandTotal;

        setSplitModalData({
            tableInfo: null,
            items: loadedItems,
            subtotal: s,
            cgst: c,
            sgst: g,
            cgstRate: preOrderTotals.cgstRate,
            sgstRate: preOrderTotals.sgstRate,
            grandTotal: tot,
            ticketId: null,
            orderType: 'Takeaway',
            preOrderId: preOrder.id,
            customerLabel: preOrder.customer_name
                ? `Takeaway - ${preOrder.customer_name}${preOrder.customer_phone ? ` (${preOrder.customer_phone})` : ''}`
                : (preOrder.table_name || 'Takeaway')
        });
        setSplitModalOpen(true);
    };

    // State 2 -> State 2 (Hold & KOT Printed)
    const collapseSentCart = (rawItems = []) => {
        const mergedMap = new Map();
        (rawItems || []).forEach(it => {
            const k = `${it.id ?? it.item_id}__${it.name}__${it.price}`;
            if (!mergedMap.has(k)) {
                mergedMap.set(k, { ...it, is_delta: false, is_cancellation: false, kot_printed: 1 });
            } else {
                const ex = mergedMap.get(k);
                ex.qty = Number(ex.qty || 0) + Number(it.qty || 0);
            }
        });
        return Array.from(mergedMap.values()).filter(it => Number(it.qty) > 0);
    };

    const handleHoldAndPrintSuccess = (cartData, ticketId, printKotRes) => {
        const targetTable = selectedTable;
        const updatedItems = collapseSentCart(cartData.cartItems || cartData.items || []);

        if (orderType === 'Dine-In') {
            // Track that KOT has been approved by Cashier
            if (targetTable) {
                kotSentTablesRef.current.add(String(targetTable));
                const matchedT = tables.find(t => t.id === targetTable || String(t.num) === String(targetTable));
                if (matchedT) {
                    kotSentTablesRef.current.add(String(matchedT.id));
                    kotSentTablesRef.current.add(String(matchedT.num));
                }
            }

            setTableCarts(prev => ({ ...prev, [targetTable]: updatedItems }));
            setTables(prev => prev.map(t => t.id === targetTable ? {
                ...t,
                status: updatedItems.length > 0 ? 'occupied' : 'empty',
                bill: updatedItems.length > 0 ? Math.round(cartData.grandTotal) : 0
            } : t));
        } else {
            setQuickCart(updatedItems);
        }

        // Update Supabase restaurant_orders: update items JSON array to have kot_printed: 1
        // Note: status stays 'Pending' to comply with Postgres CHECK (status IN ('Pending', 'Completed', 'Cancelled'))
        if (targetTable && effectiveRestaurantId) {
            try {
                const matchedT = tables.find(t => t.id === targetTable || String(t.num) === String(targetTable));
                const tableIdQuery = matchedT ? matchedT.id : targetTable;

                supabase
                    .from('restaurant_orders')
                    .update({ 
                        items: updatedItems,
                        updated_at: new Date().toISOString() 
                    })
                    .eq('restaurant_id', effectiveRestaurantId)
                    .or(`table_id.eq.${tableIdQuery},table_id.eq.${targetTable}`)
                    .eq('status', 'Pending')
                    .then(({ error }) => {
                        if (error) console.warn('Error setting kot_printed in Supabase:', error);
                    });
            } catch (err) {
                console.warn('Supabase KOT update error:', err);
            }
        }

        setActiveTicketId(ticketId);
        setRefreshGridTrigger(prev => prev + 1);

        if (printKotRes && printKotRes.message) {
            setPrintStatus(printKotRes.message);
        } else {
            setPrintStatus(`Ticket #${ticketId} KOT Routed Successfully to Kitchen!`);
        }
        setTimeout(() => setPrintStatus(null), 4000);
    };

    // State 3: Print Bill (Locks Table, Changes to Blue)
    const handlePrintBill = async (tableOrNull, openTicketOrNull) => {
        const targetTableId = tableOrNull ? tableOrNull.id : selectedTable;
        const currentTableObj = tables.find(t => t.id === targetTableId) || tableOrNull;
        const tableNumberStr = tableDisplayName(currentTableObj || tableOrNull, targetTableId);
        const items = openTicketOrNull?.items || openTicketOrNull?.cartItems || tableCarts[targetTableId] || cart;
        const ticketId = openTicketOrNull?.ticket_id || activeTicketId;

        if (!items || items.length === 0) {
            alert("No items in bill to print!");
            return;
        }

        const billTotals = calculateBillTotals(items, taxSettings);
        const bSub = billTotals.subtotal;
        const bCgst = billTotals.cgst;
        const bSgst = billTotals.sgst;
        const bGrandTotal = billTotals.grandTotal;

        // Render printable receipt off-screen before triggering OS/thermal print
        setPrintPreviewTicket({
            ticketId: ticketId || 1,
            orderType: 'Dine-In',
            restaurantName: effectiveRestaurantName,
            restaurantAddress: effectiveRestaurantAddress || undefined,
            restaurantPhone: effectiveRestaurantPhone || undefined,
            gstin: profileSettings?.gstin || '',
            fssai: profileSettings?.fssai || '',
            logoDataUrl: profileSettings?.logoDataUrl || '',
            billFooter: profileSettings?.billFooter || '',
            currency: profileSettings?.currency || '₹',
            paperSize: printerSettings?.paperSize || '80mm',
            cart: [...items],
            subtotal: bSub,
            cgstRate: billTotals.cgstRate,
            sgstRate: billTotals.sgstRate,
            cgst: bCgst,
            sgst: bSgst,
            serviceCharge: billTotals.serviceCharge,
            roundOff: billTotals.roundOff,
            grandTotal: bGrandTotal,
            tableNumber: tableNumberStr,
            captain,
            paymentMethod: 'Bill Check (Unpaid)'
        });
        await waitForReceiptRender();

        // Print physical bill receipt
        await handlePrintReceipt();
        setPrintPreviewTicket(null);

        // Update ticket in database to status: 'bill_printed' (preserving subtotal, tax, and items)
        if (ticketId) {
            try {
                const billPayload = {
                    status: 'bill_printed',
                    subtotal: bSub,
                    tax: bCgst + bSgst,
                    cgstRate: billTotals.cgstRate,
                    sgstRate: billTotals.sgstRate,
                    roundOff: billTotals.roundOff,
                    serviceCharge: billTotals.serviceCharge,
                    grandTotal: bGrandTotal,
                    cartItems: items
                };
                if (ipcRenderer && ipcRenderer.invoke) {
                    await ipcRenderer.invoke('update-open-ticket', ticketId, billPayload);
                } else if (window.electronAPI?.updateOpenTicket) {
                    await window.electronAPI.updateOpenTicket(ticketId, billPayload);
                }
            } catch (err) {
                console.warn('Update ticket to bill_printed error:', err);
            }
        }

        // Lock table and update state to Blue (bill_printed)
        setLockedTables(prev => ({ ...prev, [targetTableId]: true }));
        setTables(prev => prev.map(t => t.id === targetTableId ? { ...t, status: 'bill_printed', bill: Math.round(bGrandTotal) } : t));
        setRefreshGridTrigger(prev => prev + 1);

        setPrintStatus(`🧾 Bill Printed for Table ${tableNumberStr}! Table locked (State 3: Bill Printed)`);
        setTimeout(() => setPrintStatus(null), 4000);
    };

    // Unlock table (State 3 -> State 2)
    const handleUnlockTable = async (table, openTicket) => {
        const tableId = table.id;
        const ticketId = openTicket?.ticket_id || activeTicketId;

        setLockedTables(prev => ({ ...prev, [tableId]: false }));

        if (ticketId) {
            try {
                if (ipcRenderer && ipcRenderer.invoke) {
                    await ipcRenderer.invoke('update-open-ticket', ticketId, { status: 'open' });
                } else if (window.electronAPI?.updateOpenTicket) {
                    await window.electronAPI.updateOpenTicket(ticketId, { status: 'open' });
                }
            } catch (err) {
                console.warn('Unlock table error:', err);
            }
        }

        setTables(prev => prev.map(t => t.id === tableId ? { ...t, status: 'occupied' } : t));
        setRefreshGridTrigger(prev => prev + 1);
        setPrintStatus(`🔓 ${tableDisplayName(table, tableId)} unlocked! Staff can now add items to KOT.`);
        setTimeout(() => setPrintStatus(null), 3500);
    };

    // Open Split Billing & Multi-Tender Modal (State 4)
    const handleOpenSplitModal = (tableOrNull, openTicketOrNull) => {
        const targetTableId = tableOrNull ? tableOrNull.id : selectedTable;
        const tableObj = tables.find(t => t.id === targetTableId) || tableOrNull;
        const items = openTicketOrNull?.items || openTicketOrNull?.cartItems || tableCarts[targetTableId] || cart;
        const ticketId = openTicketOrNull?.ticket_id || activeTicketId;

        if (!items || items.length === 0) {
            alert("Cart is empty! Cannot settle.");
            return;
        }

        const calc = calculateBillTotals(items, taxSettings);

        setSplitModalData({
            tableInfo: tableObj,
            items,
            subtotal: calc.subtotal,
            cgstRate: calc.cgstRate,
            sgstRate: calc.sgstRate,
            cgst: calc.cgst,
            sgst: calc.sgst,
            serviceCharge: calc.serviceCharge,
            roundOff: calc.roundOff,
            grandTotal: calc.grandTotal,
            ticketId,
            orderType: orderType || (tableObj ? 'Dine-In' : 'Takeaway')
        });
        setSplitModalOpen(true);
    };

    // Confirm Settlement (Multi-Tender) -> State 4: Back to Green (Empty)
    const handleConfirmSettle = async (tenderDetails) => {
        if (!splitModalData) return;

        const { tableInfo, items, ticketId, orderType: modalOrderType, preOrderId, customerLabel } = splitModalData;
        const s = tenderDetails.subtotal !== undefined ? tenderDetails.subtotal : splitModalData.subtotal;
        const discountAmt = Number(tenderDetails.discount || 0);
        const cRate = tenderDetails.cgstRate !== undefined ? tenderDetails.cgstRate : (splitModalData.cgstRate ?? 2.5);
        const gRate = tenderDetails.sgstRate !== undefined ? tenderDetails.sgstRate : (splitModalData.sgstRate ?? 2.5);
        const c = tenderDetails.cgst !== undefined ? tenderDetails.cgst : splitModalData.cgst;
        const g = tenderDetails.sgst !== undefined ? tenderDetails.sgst : splitModalData.sgst;
        const svc = Number(tenderDetails.serviceCharge ?? splitModalData.serviceCharge ?? 0);
        const rOff = Number(tenderDetails.roundOff ?? splitModalData.roundOff ?? 0);
        const tot = tenderDetails.grandTotal !== undefined ? tenderDetails.grandTotal : splitModalData.grandTotal;

        const rawOrderType = modalOrderType || orderType || (tableInfo ? 'Dine-In' : 'Takeaway');
        const currentOrderType = rawOrderType === 'Delivery' && (preOrderId || activeDeliveryOrderId) ? 'Takeaway' : rawOrderType;
        const targetTable = tableInfo?.id || selectedTable;
        const tableNumberStr = currentOrderType === 'Dine-In'
            ? tableDisplayName(tableInfo, targetTable)
            : String(customerLabel || 'Takeaway').slice(0, 50);

        const paymentSummary = tenderDetails.paymentSummary;

        // Cashier cannot give a 100% discount. (No manager-PIN verify helper
        // exists in POS.jsx, so full manager-approval flow must live in the
        // split modal / auth layer; this guard at least blocks free bills
        // and leaves the modal + entered tenders untouched.)
        if (!isManager && discountAmt > 0 && s > 0 && discountAmt >= s) {
            alert('100% discount needs a Manager login. Please ask the manager to settle this bill.');
            setPrintStatus('⚠️ 100% discount blocked for Cashier — manager approval required.');
            setTimeout(() => setPrintStatus(null), 5000);
            return;
        }

        // Audit log if a discount was applied
        if (discountAmt > 0) {
            logAuditEvent({
                staff_id: currentUser?.user_id,
                staff_name: currentUser?.name || 'Staff',
                staff_role: currentUser?.role || 'cashier',
                action: 'discount_applied',
                details: `Discount ₹${discountAmt.toFixed(2)} on ${tableNumberStr} (${currentOrderType}) | Final: ₹${tot.toFixed(2)}`
            });
        }

        // Cash drawer pulse if cash was paid & drawer enabled in Printer Settings
        if (tenderDetails.cash > 0 && printerSettings?.cashDrawerEnabled !== false) {
            try {
                if (ipcRenderer && ipcRenderer.invoke) {
                    await ipcRenderer.invoke('open-cash-drawer');
                } else if (window.electronAPI?.openCashDrawer) {
                    await window.electronAPI.openCashDrawer();
                }
            } catch (err) {
                console.warn('Cash drawer error:', err);
            }
        }

        // Close existing held ticket OR save direct-settled ticket in SQLite (local truth first!)
        const isElectronHost = Boolean((ipcRenderer && ipcRenderer.send) || window.electronAPI?.saveTicket);
        const staffCreator = currentUser?.name || currentUser?.user_id || 'Staff';

        if (ticketId) {
            try {
                const closePayload = {
                    paymentMethod: paymentSummary,
                    subtotal: s,
                    tax: c + g,
                    grandTotal: tot,
                    totalPaid: tot,
                    cgstRate: cRate,
                    sgstRate: gRate,
                    roundOff: rOff,
                    discount: discountAmt,
                    serviceCharge: svc,
                    restaurantId: effectiveRestaurantId,
                    createdBy: staffCreator
                };
                if (ipcRenderer && ipcRenderer.invoke) {
                    await ipcRenderer.invoke('close-ticket', ticketId, closePayload);
                } else if (window.electronAPI?.closeTicket) {
                    await window.electronAPI.closeTicket(ticketId, closePayload);
                }
            } catch (err) {
                console.error('Failed to close ticket in DB:', err);
            }
        } else {
            const directSavePayload = {
                restaurantId: effectiveRestaurantId,
                createdBy: staffCreator,
                orderType: currentOrderType,
                tableNumber: tableNumberStr,
                subtotal: s,
                tax: c + g,
                cgstRate: cRate,
                sgstRate: gRate,
                roundOff: rOff,
                discount: discountAmt,
                serviceCharge: svc,
                grandTotal: tot,
                paymentMethod: paymentSummary || 'Cash',
                captain: tenderDetails.captain || captain,
                status: 'paid',
                totalPaid: tot,
                cartItems: items,
                skipCloudSync: false
            };
            if (ipcRenderer && ipcRenderer.send) {
                ipcRenderer.send('save-ticket', directSavePayload);
            } else if (window.electronAPI?.saveTicket) {
                window.electronAPI.saveTicket(directSavePayload);
            }
        }

        const fallbackDailyTicket = getNextDailyTicket();
        const safeTicketId = (typeof ticketId === 'number' && ticketId > 0 && ticketId < 2147483647)
            ? ticketId
            : fallbackDailyTicket.dbTicketId;
        const dailySeq = (typeof ticketId === 'number' && ticketId >= 200000000 && ticketId <= 999999999)
            ? parseInt(String(ticketId).slice(6), 10)
            : (ticketId && ticketId < 10000 ? ticketId : fallbackDailyTicket.dailySeq);

        // In Electron mode, SQLite background sync queue uploads & tracks cloud_synced state reliably offline-to-online.
        // Only run direct renderer Supabase upsert in browser-only fallback mode.
        if (!isElectronHost && effectiveRestaurantId) {
            try {
                const orderItems = items || [];
                const bSub = Number(s) || 0;
                const bTax = Number((c + g).toFixed(2));
                const bTotal = Number(tot) || 0;

                const { error: ticketErr } = await supabase
                    .from('sales_tickets')
                    .upsert({
                        restaurant_id: effectiveRestaurantId,
                        ticket_id: safeTicketId,
                        order_type: currentOrderType,
                        table_number: tableNumberStr,
                        subtotal: bSub,
                        tax: bTax,
                        cgst: c,
                        sgst: g,
                        cgst_rate: cRate,
                        sgst_rate: gRate,
                        discount: discountAmt,
                        service_charge: svc,
                        round_off: rOff,
                        grand_total: bTotal,
                        payment_method: paymentSummary || 'Cash',
                        captain: tenderDetails.captain || captain,
                        created_by: staffCreator,
                        status: 'paid',
                        total_paid: bTotal
                    }, { onConflict: 'restaurant_id,ticket_id' });

                if (ticketErr) {
                    console.error('sales_tickets upsert error:', ticketErr);
                } else {
                    await supabase
                        .from('sales_ticket_items')
                        .delete()
                        .eq('restaurant_id', effectiveRestaurantId)
                        .eq('ticket_id', safeTicketId);

                    const lineItems = orderItems.map(i => ({
                        restaurant_id: effectiveRestaurantId,
                        ticket_id: safeTicketId,
                        item_id: Number(i.item_id || i.id || 0),
                        item_name: i.name || 'Item',
                        quantity: Number(i.qty || 1),
                        price_at_time: Number(i.price || 0),
                        kot_printed: Number(i.kot_printed || 1)
                    }));

                    if (lineItems.length > 0) {
                        const { error: itemErr } = await supabase
                            .from('sales_ticket_items')
                            .insert(lineItems);
                        if (itemErr) console.error('sales_ticket_items insert error:', itemErr);
                    }
                }
            } catch (err) {
                console.warn('Supabase sales_tickets write error:', err);
            }
        }

        if (isElectronHost) {
            setTimeout(() => refreshSyncStatus(), 700);
        }

        // Reset Table to State 4: Settled / Empty (Green)
        if (currentOrderType === 'Dine-In') {
            setTableCarts(prev => ({ ...prev, [targetTable]: [] }));
            setTables(prev => prev.map(t => t.id === targetTable ? { ...t, status: 'empty', bill: 0 } : t));
            kotSentTablesRef.current.delete(String(targetTable));
            qrSyncedTablesRef.current.delete(String(targetTable));
            const matchedT = tables.find(t => t.id === targetTable || String(t.num) === String(targetTable));
            if (matchedT) {
                kotSentTablesRef.current.delete(String(matchedT.id));
                kotSentTablesRef.current.delete(String(matchedT.num));
            }
            
            // Mark pending QR orders for this table as Completed in Supabase
            if (effectiveRestaurantId) {
                try {
                    supabase
                        .from('restaurant_orders')
                        .update({ status: 'Completed', updated_at: new Date().toISOString() })
                        .eq('restaurant_id', effectiveRestaurantId)
                        .or(`table_id.eq.${targetTable},table_name.eq.${tableNumberStr}`)
                        .in('status', ['Pending', 'pending', 'KOT_Printed', 'kot_printed'])
                        .then(({ error }) => {
                            if (error) console.warn('Error marking restaurant_orders completed:', error);
                        });
                } catch (err) {
                    console.warn('Supabase completion error:', err);
                }
            }
        } else {
            const settledPreOrderId = preOrderId || activeDeliveryOrderId;
            if (!settledPreOrderId) {
                setQuickCart([]);
            } else {
                setDeliveryPreOrders(prev => prev.filter(o => o.id !== settledPreOrderId));
                setActiveDeliveryOrderId(null);
                if (effectiveRestaurantId) {
                    try {
                        supabase
                            .from('restaurant_orders')
                            .update({ status: 'Completed', updated_at: new Date().toISOString() })
                            .eq('restaurant_id', effectiveRestaurantId)
                            .eq('id', settledPreOrderId)
                            .then(({ error }) => {
                                if (error) console.warn('Error completing takeaway pre-order:', error);
                            });
                    } catch (err) {
                        console.warn('Supabase pre-order completion error:', err);
                    }
                }
            }
        }

        setLockedTables(prev => ({ ...prev, [targetTable]: false }));

        const completed = {
            ticketId: ticketId || safeTicketId,
            dailySeq: dailySeq || null,
            restaurantName: effectiveRestaurantName,
            restaurantAddress: effectiveRestaurantAddress || undefined,
            restaurantPhone: effectiveRestaurantPhone || undefined,
            gstin: profileSettings?.gstin || '',
            fssai: profileSettings?.fssai || '',
            logoDataUrl: profileSettings?.logoDataUrl || '',
            billFooter: profileSettings?.billFooter || '',
            currency: profileSettings?.currency || '₹',
            paperSize: printerSettings?.paperSize || '80mm',
            orderType: currentOrderType,
            createdAt: new Date().toLocaleString('en-IN', {
                timeZone: 'Asia/Kolkata',
                day: '2-digit',
                month: 'short',
                year: 'numeric',
                hour: '2-digit',
                minute: '2-digit',
                hour12: true
            }),
            cart: [...items],
            subtotal: s,
            discount: discountAmt,
            cgstRate: cRate,
            sgstRate: gRate,
            cgst: c,
            sgst: g,
            serviceCharge: svc,
            roundOff: rOff,
            grandTotal: tot,
            selectedTable: targetTable,
            tableNumber: tableNumberStr,
            paymentMethod: paymentSummary,
            captain: tenderDetails.captain || captain,
            cashierName: currentUser?.name || captain,
            staffRole: currentUser?.role || 'cashier'
        };

        setCompletedTicket(completed);
        setActiveTicketId(null);
        setSplitModalOpen(false);
        setSplitModalData(null);
        setRefreshGridTrigger(prev => prev + 1);

        setPrintStatus(`✓ ${tableNumberStr} Settled (${paymentSummary}) & Reset to Empty!`);

        // Auto-print only after the settled receipt has rendered, so it
        // never prints blank or the previous bill.
        if (printerSettings?.autoPrintBill !== false) {
            await waitForReceiptRender();
            await handlePrintReceipt();
        }
        setTimeout(() => setPrintStatus(null), 4000);
    };

    // Table Shift (Transfer)
    const handleShiftTable = async (fromTable, toTable, ticket) => {
        if (!fromTable || !toTable) return;
        const ticketId = ticket?.ticket_id || activeTicketId;
        const items = tableCarts[fromTable.id] || ticket?.items || ticket?.cartItems || [];

        // 1. Update ticket in database with new table number
        if (ticketId) {
            try {
                if (ipcRenderer && ipcRenderer.invoke) {
                    await ipcRenderer.invoke('update-open-ticket', ticketId, {
                        tableNumber: toTable.num,
                        table_number: toTable.num
                    });
                } else if (window.electronAPI?.updateOpenTicket) {
                    await window.electronAPI.updateOpenTicket(ticketId, {
                        tableNumber: toTable.num,
                        table_number: toTable.num
                    });
                }
            } catch (err) {
                console.error('Error shifting ticket in DB:', err);
            }
        }

        // 1b. Sync table shift to Supabase restaurant_orders so 4s polling doesn't revert QR order
        if (effectiveRestaurantId) {
            try {
                await supabase
                    .from('restaurant_orders')
                    .update({
                        table_id: String(toTable.id),
                        table_name: toTable.num,
                        updated_at: new Date().toISOString()
                    })
                    .eq('restaurant_id', effectiveRestaurantId)
                    .or(`table_id.eq.${fromTable.id},table_name.eq.${fromTable.num}`)
                    .in('status', ['Pending', 'pending', 'KOT_Printed', 'kot_printed']);
            } catch (err) {
                console.warn('Error shifting QR order in Supabase:', err);
            }
        }

        // 2. Move table carts
        setTableCarts(prev => {
            const next = { ...prev };
            next[toTable.id] = items;
            delete next[fromTable.id];
            return next;
        });

        // 3. Move table status
        const currentBill = ticket?.grand_total || (tables.find(t => t.id === fromTable.id)?.bill || 0);
        setTables(prev => prev.map(t => {
            if (t.id === fromTable.id) return { ...t, status: 'empty', bill: 0 };
            if (t.id === toTable.id) return { ...t, status: 'occupied', bill: currentBill };
            return t;
        }));

        setSelectedTable(toTable.id);
        setRefreshGridTrigger(prev => prev + 1);

        setPrintStatus(`🔀 Table Shifted: ${fromTable.num} ➔ ${toTable.num} successfully!`);
        setTimeout(() => setPrintStatus(null), 4000);
    };

    // Table Merge
    const handleMergeTables = async (sourceTable, targetTable, sourceTicket, targetTicket) => {
        if (!sourceTable || !targetTable) return;
        const sourceItems = sourceTicket?.items || sourceTicket?.cartItems || tableCarts[sourceTable.id] || [];
        const targetItems = targetTicket?.items || targetTicket?.cartItems || tableCarts[targetTable.id] || [];

        const combinedItems = [...targetItems, ...sourceItems];
        const combTotals = calculateBillTotals(combinedItems, taxSettings);
        const combSubtotal = combTotals.subtotal;
        const combTax = combTotals.cgst + combTotals.sgst;
        const combGrandTotal = combTotals.grandTotal;

        const targetTicketId = targetTicket?.ticket_id;
        const sourceTicketId = sourceTicket?.ticket_id;

        // 1. Update target ticket in DB with combined items & total
        if (targetTicketId) {
            try {
                if (ipcRenderer && ipcRenderer.invoke) {
                    await ipcRenderer.invoke('update-open-ticket', targetTicketId, {
                        subtotal: combSubtotal,
                        tax: combTax,
                        cgstRate: combTotals.cgstRate,
                        sgstRate: combTotals.sgstRate,
                        serviceCharge: combTotals.serviceCharge,
                        roundOff: combTotals.roundOff,
                        grandTotal: combGrandTotal,
                        cartItems: combinedItems
                    });
                } else if (window.electronAPI?.updateOpenTicket) {
                    await window.electronAPI.updateOpenTicket(targetTicketId, {
                        subtotal: combSubtotal,
                        tax: combTax,
                        cgstRate: combTotals.cgstRate,
                        sgstRate: combTotals.sgstRate,
                        serviceCharge: combTotals.serviceCharge,
                        roundOff: combTotals.roundOff,
                        grandTotal: combGrandTotal,
                        cartItems: combinedItems
                    });
                }
            } catch (err) {
                console.error('Error updating target ticket in DB:', err);
            }
        }

        // 2. Close source ticket as MERGED with zero revenue. Passing only a
        // string let close-ticket treat it as a paid bill at full total, so
        // dashboard/reports double-counted the merged amount.
        if (sourceTicketId) {
            const mergedClosePayload = {
                status: 'merged',
                paymentMethod: `Merged into ${tableDisplayName(targetTable)}`,
                note: `Merged into ${tableDisplayName(targetTable)}`,
                subtotal: 0,
                tax: 0,
                cgstRate: 0,
                sgstRate: 0,
                discount: 0,
                serviceCharge: 0,
                roundOff: 0,
                grandTotal: 0,
                totalPaid: 0,
                restaurantId: effectiveRestaurantId,
                createdBy: currentUser?.name || currentUser?.user_id || 'Staff'
            };
            try {
                if (ipcRenderer && ipcRenderer.invoke) {
                    await ipcRenderer.invoke('close-ticket', sourceTicketId, mergedClosePayload);
                } else if (window.electronAPI?.closeTicket) {
                    await window.electronAPI.closeTicket(sourceTicketId, mergedClosePayload);
                }
            } catch (err) {
                console.warn('Error closing merged source ticket:', err);
            }
        }

        // 2b. Sync table merge to Supabase restaurant_orders
        if (effectiveRestaurantId) {
            try {
                await supabase
                    .from('restaurant_orders')
                    .update({
                        table_id: String(targetTable.id),
                        table_name: targetTable.num,
                        updated_at: new Date().toISOString()
                    })
                    .eq('restaurant_id', effectiveRestaurantId)
                    .or(`table_id.eq.${sourceTable.id},table_name.eq.${sourceTable.num}`)
                    .in('status', ['Pending', 'pending', 'KOT_Printed', 'kot_printed']);
            } catch (err) {
                console.warn('Error merging QR orders in Supabase:', err);
            }
        }

        // 3. Update React state
        setTableCarts(prev => {
            const next = { ...prev };
            next[targetTable.id] = combinedItems;
            delete next[sourceTable.id];
            return next;
        });

        setTables(prev => prev.map(t => {
            if (t.id === sourceTable.id) return { ...t, status: 'empty', bill: 0 };
            if (t.id === targetTable.id) return { ...t, status: 'occupied', bill: Math.round(combGrandTotal) };
            return t;
        }));

        setSelectedTable(targetTable.id);
        setActiveTicketId(targetTicketId || null);
        setRefreshGridTrigger(prev => prev + 1);

        setPrintStatus(`🔗 Tables Merged: ${tableDisplayName(sourceTable)} merged into ${tableDisplayName(targetTable)}! Total: ₹${combGrandTotal.toFixed(2)}`);
        setTimeout(() => setPrintStatus(null), 4500);
    };

    // Dynamic categories computed from active menu items and stored custom categories
    const categoriesList = useMemo(() => {
        let storedCats = [];
        try {
            const raw = localStorage.getItem('dine360_categories');
            if (raw) storedCats = JSON.parse(raw);
        } catch (e) {}
        const fromMenu = menuItems.map(i => i.category).filter(Boolean);
        const combined = [...new Set([...storedCats, ...fromMenu])];
        return combined.length > 0 ? ["All", ...combined] : DEFAULT_CATEGORIES;
    }, [menuItems]);

    // Filter items by category & search query
    const filteredItems = menuItems.filter(item => {
        const matchesCategory = activeCategory === "All" || item.category === activeCategory;
        const matchesSearch = !searchQuery.trim() || item.name.toLowerCase().includes(searchQuery.toLowerCase().trim());
        return matchesCategory && matchesSearch;
    });

    const emptyCount = tables.filter(t => t.status === 'empty').length;
    const occupiedCount = tables.filter(t => t.status === 'occupied').length;
    const billPrintedCount = tables.filter(t => t.status === 'bill_printed').length;

    return (
        <div className="flex h-screen w-full bg-gray-50 overflow-hidden relative">
            {/* Live QR Order Incoming Notification Banner */}
            {liveOrderNotification && (
                <div className="fixed top-5 left-1/2 -translate-x-1/2 z-50 max-w-xl w-full px-4 animate-bounce-once">
                    <div className="bg-slate-900 text-white rounded-2xl shadow-2xl border-2 border-orange-500/80 p-4 flex items-center justify-between gap-4 backdrop-blur-md">
                        <div className="flex items-center gap-3">
                            <span className="w-10 h-10 rounded-xl bg-orange-500 flex items-center justify-center text-xl shrink-0 animate-pulse">
                                🔔
                            </span>
                            <div>
                                <div className="flex items-center gap-2">
                                    <span className="font-black text-white text-base">
                                        {liveOrderNotification.isDeliveryPreOrder
                                            ? `🛵 Pre-Order Takeaway: ${liveOrderNotification.tableNum}`
                                            : `New QR Order: ${liveOrderNotification.tableNum}`}
                                    </span>
                                    <span className="bg-orange-500/20 text-orange-400 text-[10px] font-black uppercase px-2 py-0.5 rounded-full border border-orange-500/30">Live</span>
                                </div>
                                <p className="text-xs text-slate-300">
                                    {liveOrderNotification.itemsCount} Items • <span className="font-bold text-emerald-400">₹{liveOrderNotification.amount}</span> • {liveOrderNotification.time}
                                </p>
                            </div>
                        </div>
                        <div className="flex items-center gap-2">
                            <button
                                onClick={() => {
                                    if (liveOrderNotification.isDeliveryPreOrder) {
                                        setOrderType("Delivery");
                                        setSelectedTable(null);
                                    } else {
                                        setOrderType("Dine-In");
                                        setSelectedTable(liveOrderNotification.tableId);
                                    }
                                    setView("menu");
                                    setLiveOrderNotification(null);
                                }}
                                className="px-3.5 py-2 bg-gradient-to-r from-orange-500 to-amber-500 hover:from-orange-600 hover:to-amber-600 text-white text-xs font-bold rounded-xl shadow-md transition-all cursor-pointer flex items-center gap-1.5"
                            >
                                <span>{liveOrderNotification.isDeliveryPreOrder ? 'View in Delivery' : 'View & KOT'}</span> ➔
                            </button>
                            <button
                                onClick={() => setLiveOrderNotification(null)}
                                className="p-2 text-slate-400 hover:text-white rounded-xl hover:bg-slate-800 transition-colors cursor-pointer text-xs"
                                title="Dismiss"
                            >
                                ✕
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* Sliding Sidebar Drawer */}
            {isSidebarOpen && (
                <div className="fixed inset-0 z-50 flex animate-fade-in">
                    {/* Backdrop */}
                    <div
                        className="fixed inset-0 bg-black/60 backdrop-blur-xs transition-opacity cursor-pointer"
                        onClick={() => setIsSidebarOpen(false)}
                    />

                    {/* Drawer Panel */}
                    <div className="relative w-80 max-w-[85vw] bg-white text-gray-900 h-full shadow-2xl flex flex-col z-10">
                        {/* Drawer Header */}
                        <div className="p-5 border-b border-gray-200 flex justify-between items-center bg-white">
                            <div className="flex items-center gap-2.5">
                                <span className="w-8 h-8 rounded-lg bg-orange-500 flex items-center justify-center font-black text-white text-base">
                                    {effectiveRestaurantName.charAt(0).toUpperCase()}
                                </span>
                                <div>
                                    <h2 className="font-black text-gray-900 text-base leading-tight">{effectiveRestaurantName}</h2>
                                    <p className="text-[11px] text-gray-500">Navigation Menu</p>
                                </div>
                            </div>
                            <button
                                onClick={() => setIsSidebarOpen(false)}
                                className="p-1.5 text-gray-500 hover:text-gray-900 rounded-lg hover:bg-gray-100 transition-colors cursor-pointer"
                            >
                                ✕
                            </button>
                        </div>

                        {/* Staff Profile Card */}
                        <div className="p-4 mx-4 mt-4 bg-gray-50 rounded-xl border border-gray-200 flex items-center gap-3">
                            <div className="w-10 h-10 rounded-full bg-gray-200 flex items-center justify-center text-lg">
                                👤
                            </div>
                            <div className="flex-1 truncate">
                                <h4 className="font-bold text-sm text-gray-900 truncate">{currentUser?.name || 'Staff User'}</h4>
                                <span className="text-[11px] font-semibold text-emerald-600 uppercase tracking-wider">
                                    {currentUser?.role === 'manager' ? '👑 Manager' : '🧾 Cashier'}
                                </span>
                            </div>
                        </div>

                        {/* Navigation Links inside Drawer */}
                        <div className="p-4 space-y-2 flex-1 overflow-y-auto">
                            {isManager && (
                                <>
                                    <div className="text-[11px] font-bold uppercase tracking-wider text-gray-400 px-3 py-1">
                                        Core Management (Manager)
                                    </div>

                                    <button
                                        onClick={() => { setIsSidebarOpen(false); onNavigate('dashboard'); }}
                                        className="w-full flex items-center gap-3 px-3.5 py-3 rounded-xl text-sm font-bold text-gray-800 hover:bg-gray-100 hover:text-gray-900 transition-all cursor-pointer text-left group"
                                    >
                                        <span className="text-lg p-2 rounded-lg bg-emerald-500/10 text-emerald-600 group-hover:bg-emerald-500 group-hover:text-white transition-all">
                                            📊
                                        </span>
                                        <div>
                                            <div className="font-bold">Dashboard</div>
                                            <div className="text-xs text-gray-500 font-normal">Analytics, sales & daily reports</div>
                                        </div>
                                    </button>

                                    <button
                                        onClick={() => { setIsSidebarOpen(false); onNavigate('inventory'); }}
                                        className="w-full flex items-center gap-3 px-3.5 py-3 rounded-xl text-sm font-bold text-gray-800 hover:bg-gray-100 hover:text-gray-900 transition-all cursor-pointer text-left group"
                                    >
                                        <span className="text-lg p-2 rounded-lg bg-indigo-500/10 text-indigo-400 group-hover:bg-indigo-500 group-hover:text-white transition-all">
                                            📦
                                        </span>
                                        <div>
                                            <div className="font-bold">Inventory</div>
                                            <div className="text-xs text-gray-500 font-normal">Menu items, stock & prices</div>
                                        </div>
                                    </button>

                                    <button
                                        onClick={() => { setIsSidebarOpen(false); onNavigate('tables'); }}
                                        className="w-full flex items-center gap-3 px-3.5 py-3 rounded-xl text-sm font-bold text-gray-800 hover:bg-gray-100 hover:text-gray-900 transition-all cursor-pointer text-left group"
                                    >
                                        <span className="text-lg p-2 rounded-lg bg-orange-500/10 text-orange-400 group-hover:bg-orange-500 group-hover:text-white transition-all">
                                            ❖
                                        </span>
                                        <div>
                                            <div className="font-bold">Tables & QR Code Setup</div>
                                            <div className="text-xs text-gray-500 font-normal">Configure tables & print QR codes</div>
                                        </div>
                                    </button>

                                    <button
                                        onClick={() => { setIsSidebarOpen(false); onNavigate('dashboard'); }}
                                        className="w-full flex items-center gap-3 px-3.5 py-3 rounded-xl text-sm font-bold text-gray-800 hover:bg-gray-100 hover:text-gray-900 transition-all cursor-pointer text-left group"
                                    >
                                        <span className="text-lg p-2 rounded-lg bg-amber-500/10 text-amber-600 group-hover:bg-amber-500 group-hover:text-white transition-all">
                                            🌙
                                        </span>
                                        <div>
                                            <div className="font-bold">Day-End Summary</div>
                                            <div className="text-xs text-gray-500 font-normal">Today sales & payment breakup (Dashboard)</div>
                                        </div>
                                    </button>

                                    <div className="border-t border-gray-200 my-3"></div>
                                </>
                            )}

                            <div className="text-[11px] font-bold uppercase tracking-wider text-gray-400 px-3 py-1">
                                POS Views
                            </div>

                            <button
                                onClick={() => { setIsSidebarOpen(false); setView('dine-in'); }}
                                className={`w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-xs font-bold transition-all cursor-pointer ${view === 'dine-in' ? 'bg-orange-500 text-white' : 'text-gray-700 hover:bg-gray-100'}`}
                            >
                                <span>🍽️</span> Dine-In Floor Plan (F2)
                            </button>

                            <button
                                onClick={() => { setIsSidebarOpen(false); setView('menu'); }}
                                className={`w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-xs font-bold transition-all cursor-pointer ${view === 'menu' ? 'bg-orange-500 text-white' : 'text-gray-700 hover:bg-gray-100'}`}
                            >
                                <span>📋</span> Menu View
                            </button>

                            <div className="border-t border-gray-200 my-3"></div>

                            <div className="text-[11px] font-bold uppercase tracking-wider text-gray-400 px-3 py-1">
                                Settings & Tools
                            </div>

                            {isManager && (
                                <button
                                    type="button"
                                    onClick={() => { setIsSidebarOpen(false); setThreeDotInitialTab('profile'); setShowThreeDotModal(true); }}
                                    className="w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-xs font-bold text-gray-700 hover:bg-gray-100 hover:text-gray-900 transition-all cursor-pointer text-left"
                                >
                                    <span>🏪</span><span>Restaurant Profile / Settings</span>
                                </button>
                            )}
                            {isManager && (
                                <button
                                    type="button"
                                    onClick={() => { setIsSidebarOpen(false); setShowStaffAuditModal(true); }}
                                    className="w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-xs font-bold text-gray-700 hover:bg-gray-100 hover:text-gray-900 transition-all cursor-pointer text-left"
                                >
                                    <span>👥</span><span>Staff & PIN Management</span>
                                </button>
                            )}
                            <button
                                type="button"
                                onClick={() => { setIsSidebarOpen(false); setThreeDotInitialTab('printer'); setShowThreeDotModal(true); }}
                                className="w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-xs font-bold text-gray-700 hover:bg-gray-100 hover:text-gray-900 transition-all cursor-pointer text-left"
                            >
                                <span>🖨️</span><span>{isManager ? 'Printer Settings' : 'Printer Test Print'}</span>
                            </button>
                            {isManager && (
                                <button
                                    type="button"
                                    onClick={() => { setIsSidebarOpen(false); setShowTaxModal(true); }}
                                    className="w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-xs font-bold text-gray-700 hover:bg-gray-100 hover:text-gray-900 transition-all cursor-pointer text-left"
                                >
                                    <span>🧾</span><span>Tax (GST) Settings</span>
                                </button>
                            )}
                            <button
                                type="button"
                                onClick={() => { setIsSidebarOpen(false); setThreeDotInitialTab('backup'); setShowThreeDotModal(true); }}
                                className="w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-xs font-bold text-gray-700 hover:bg-gray-100 hover:text-gray-900 transition-all cursor-pointer text-left"
                            >
                                <span>💾</span><span>{isManager ? 'Backup / Restore' : 'Backup Now'}</span>
                            </button>
                            {isManager && (
                                <button
                                    type="button"
                                    onClick={() => { setIsSidebarOpen(false); setThreeDotInitialTab('reports'); setShowThreeDotModal(true); }}
                                    className="w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-xs font-bold text-gray-700 hover:bg-gray-100 hover:text-gray-900 transition-all cursor-pointer text-left"
                                >
                                    <span>📊</span><span>Reports Export (CSV / PDF)</span>
                                </button>
                            )}
                            {isManager && (
                                <button
                                    type="button"
                                    onClick={() => { setIsSidebarOpen(false); setThreeDotInitialTab('subscription'); setShowThreeDotModal(true); }}
                                    className="w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-xs font-bold text-gray-700 hover:bg-gray-100 hover:text-gray-900 transition-all cursor-pointer text-left"
                                >
                                    <span>👑</span><span>Subscription / Plan</span>
                                </button>
                            )}
                            {isManager && (
                                <button
                                    type="button"
                                    onClick={() => { setIsSidebarOpen(false); setThreeDotInitialTab('updates'); setShowThreeDotModal(true); }}
                                    className="w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-xs font-bold text-gray-700 hover:bg-gray-100 hover:text-gray-900 transition-all cursor-pointer text-left"
                                >
                                    <span>🔄</span><span>Check for Updates</span>
                                </button>
                            )}
                            <button
                                type="button"
                                onClick={() => { setIsSidebarOpen(false); setThreeDotInitialTab('help'); setShowThreeDotModal(true); }}
                                className="w-full flex items-center gap-3 px-3.5 py-2.5 rounded-xl text-xs font-bold text-gray-700 hover:bg-gray-100 hover:text-gray-900 transition-all cursor-pointer text-left"
                            >
                                <span>🆘</span><span>Help / Support</span>
                            </button>
                        </div>

                        {/* Drawer Footer */}
                        <div className="p-4 border-t border-gray-200 space-y-2 bg-white">
                            <button
                                type="button"
                                onClick={() => { setIsSidebarOpen(false); onNavigate('lock'); }}
                                className="w-full flex items-center justify-center gap-2 px-3.5 py-2.5 rounded-xl text-xs font-bold bg-gray-100 hover:bg-gray-200 text-gray-800 border border-gray-300 transition-all cursor-pointer"
                            >
                                <span>🔒</span><span>Lock Screen</span>
                            </button>
                            <button
                                type="button"
                                onClick={() => { setIsSidebarOpen(false); setThreeDotInitialTab('logout'); setShowThreeDotModal(true); }}
                                className="w-full flex items-center justify-center gap-2 px-3.5 py-2.5 rounded-xl text-xs font-bold bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 transition-all cursor-pointer"
                            >
                                <span>🚪</span><span>Logout</span>
                            </button>
                            <div className="text-[10px] text-center text-gray-400">
                                Dine360 POS v1.2.11 • {effectiveRestaurantName}
                            </div>
                        </div>
                    </div>
                </div>
            )}

            {/* LEFT COLUMN: 70% */}
            <div className="w-[70%] h-full flex flex-col border-r border-gray-200 bg-gray-50">
                {/* Header */}
                <header className="bg-white border-b border-gray-200 px-6 py-4 flex justify-between items-center shadow-xs z-10">
                    <div className="flex items-center gap-3">
                        {/* 3-line Toggle Menu (Hamburger) to the LEFT of Royal Spice */}
                        <button
                            type="button"
                            onClick={() => setIsSidebarOpen(true)}
                            className="p-2 hover:bg-slate-100 rounded-xl text-slate-700 transition-colors cursor-pointer flex flex-col justify-center items-center gap-1 w-10 h-10 border border-slate-200 shadow-2xs"
                            title="Open Sidebar Menu (Navigation, Settings, Reports & Logout)"
                        >
                            <span className="w-5 h-0.5 bg-slate-800 rounded-full"></span>
                            <span className="w-5 h-0.5 bg-slate-800 rounded-full"></span>
                            <span className="w-5 h-0.5 bg-slate-800 rounded-full"></span>
                        </button>

                        <div>
                            <h1 className="text-2xl font-black text-gray-900 tracking-tight leading-tight">{effectiveRestaurantName}</h1>
                            <div className="flex items-center gap-2 mt-0.5">
                                {!isOnline ? (
                                    <span
                                        className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-bold bg-rose-50 text-rose-700 border border-rose-200"
                                        title="Internet disconnected — billing saves safely to local SQLite and auto-syncs when online"
                                    >
                                        <span className="h-2 w-2 rounded-full bg-rose-500"></span>
                                        Offline{pendingSyncCount > 0 ? ` (${pendingSyncCount} pending)` : ' (SQLite)'}
                                    </span>
                                ) : pendingSyncCount > 0 ? (
                                    <button
                                        type="button"
                                        onClick={handleTriggerCloudSync}
                                        disabled={isManualSyncing}
                                        className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-bold bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-300 cursor-pointer disabled:bg-amber-100 disabled:text-amber-900 disabled:border-amber-400 disabled:cursor-not-allowed disabled:opacity-100"
                                        title={lastSyncError ? `Sync error: ${lastSyncError} Click to retry.` : 'Click to sync pending offline bills to cloud now'}
                                    >
                                        <span className="h-2 w-2 rounded-full bg-amber-500 animate-pulse"></span>
                                        {isManualSyncing ? 'Syncing...' : `Pending (${pendingSyncCount})${lastSyncError ? ' ⚠' : ''}`}
                                    </button>
                                ) : lastSyncError ? (
                                    <button
                                        type="button"
                                        onClick={handleTriggerCloudSync}
                                        disabled={isManualSyncing}
                                        className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-bold bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-300 cursor-pointer disabled:opacity-60"
                                        title={`Sync error: ${lastSyncError} Click to retry.`}
                                    >
                                        <span className="h-2 w-2 rounded-full bg-rose-500"></span>
                                        {isManualSyncing ? 'Syncing...' : 'Sync error ⚠'}
                                    </button>
                                ) : (
                                    <span
                                        className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200"
                                        title={lastSyncTime ? `Last synced: ${new Date(lastSyncTime).toLocaleTimeString('en-IN')}` : 'Cloud synced'}
                                    >
                                        <span className="h-2 w-2 rounded-full bg-emerald-500 animate-pulse"></span>
                                        Synced
                                    </span>
                                )}
                                <span className="text-xs text-gray-400 font-semibold ml-1">| {currentTime}</span>
                            </div>
                        </div>
                    </div>

                    <div className="flex items-center gap-3">
                        {/* Current Staff Badge */}
                        <div className="bg-slate-100 px-3 py-1.5 rounded-xl border border-slate-200 flex items-center gap-2 text-xs font-bold text-slate-700">
                            <span className="w-2 h-2 rounded-full bg-emerald-500"></span>
                            <span>👤 {currentUser?.name || 'Staff'} ({currentUser?.role === 'manager' ? 'Manager' : 'Cashier'})</span>
                        </div>

                        {/* View Switcher: Menu View vs Dine In */}
                        <div className="bg-gray-100 p-1 rounded-xl flex border border-gray-200 shadow-2xs">
                            <button
                                onClick={() => setView("menu")}
                                className={`px-4 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${view === "menu" ? "bg-white shadow-xs text-gray-900" : "text-gray-500 hover:text-gray-900"}`}
                            >
                                Menu View
                            </button>
                            <button
                                type="button"
                                onClick={() => setView("dine-in")}
                                className={`px-4 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer flex items-center gap-1.5 ${view === "dine-in" ? "bg-white shadow-xs text-orange-600" : "text-gray-500 hover:text-gray-900"}`}
                            >
                                <span>🍽️</span> Floor Plan
                            </button>
                        </div>
                    </div>
                </header>

                {/* Print / Action Notification Toast */}
                {printStatus && (
                    <div className="mx-6 mt-3 p-3 text-xs font-bold text-center text-emerald-900 bg-emerald-50 border border-emerald-300 rounded-xl shadow-xs animate-fade-in">
                        {printStatus}
                    </div>
                )}

                {/* Main Content Area */}
                <div className="flex-1 overflow-auto p-6">
                    {view === "menu" ? (
                        <>
                            {/* Search Bar & Shortcuts Pill */}
                            <div className="flex gap-3 mb-4 items-center">
                                <div className="relative flex-1">
                                    <span className="absolute inset-y-0 left-0 flex items-center pl-3.5 text-gray-400 text-sm">
                                        🔍
                                    </span>
                                    <input
                                        ref={searchInputRef}
                                        type="text"
                                        value={searchQuery}
                                        onChange={(e) => setSearchQuery(e.target.value)}
                                        placeholder="Search menu items... (Press Spacebar to search)"
                                        className="w-full pl-10 pr-20 py-2.5 bg-white border border-gray-200 rounded-xl text-xs font-bold text-gray-900 placeholder:text-gray-400 placeholder:font-normal focus:outline-hidden focus:ring-2 focus:ring-orange-500 shadow-2xs"
                                    />
                                    {searchQuery ? (
                                        <button
                                            onClick={() => setSearchQuery("")}
                                            className="absolute inset-y-0 right-0 flex items-center pr-3 text-gray-400 hover:text-gray-600 text-xs font-bold cursor-pointer"
                                        >
                                            Clear
                                        </button>
                                    ) : (
                                        <span className="absolute inset-y-0 right-0 flex items-center pr-3 text-[10px] font-mono text-gray-400 pointer-events-none">
                                            [Spacebar]
                                        </span>
                                    )}
                                </div>

                                <div className="hidden lg:flex items-center gap-1.5 text-[11px] font-semibold text-gray-500 bg-white px-3 py-2 rounded-xl border border-gray-200 shadow-2xs">
                                    <span>⚡ <strong className="text-gray-800">F2</strong> Dine-In</span>
                                    <span>•</span>
                                    <span><strong className="text-gray-800">F3</strong> Takeaway</span>
                                    <span>•</span>
                                    <span><strong className="text-gray-800">F4</strong> KOT</span>
                                </div>
                            </div>

                            {/* Categories */}
                            <div className="flex gap-2 overflow-x-auto pb-3 mb-4">
                                {categoriesList.map(cat => (
                                    <button
                                        key={cat}
                                        onClick={() => setActiveCategory(cat)}
                                        className={`px-5 py-2 rounded-full text-xs font-bold whitespace-nowrap transition-all border cursor-pointer ${activeCategory === cat ? 'bg-orange-500 text-white border-transparent shadow-sm' : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-50'}`}
                                    >
                                        {cat}
                                    </button>
                                ))}
                            </div>

                            {/* Item Grid */}
                            {filteredItems.length > 0 ? (
                                <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-4">
                                    {filteredItems.map(item => (
                                        <div
                                            key={item.id}
                                            onClick={() => addToCart(item)}
                                            className="bg-white border border-gray-200 hover:border-orange-400 hover:bg-orange-50/20 p-4 rounded-2xl shadow-xs transition-all duration-200 flex flex-col justify-between cursor-pointer transform hover:-translate-y-0.5"
                                        >
                                            <div>
                                                <div className="flex justify-between items-start mb-2">
                                                    <div className={`w-4 h-4 border flex items-center justify-center p-0.5 ${item.type === 'veg' ? 'border-green-600' : 'border-red-600'}`}>
                                                        <div className={`w-2 h-2 rounded-full ${item.type === 'veg' ? 'bg-green-600' : 'bg-red-600'}`}></div>
                                                    </div>
                                                    <span className="text-[10px] font-bold text-gray-600 uppercase tracking-wider">{item.category}</span>
                                                </div>
                                                <h3 className="font-bold text-gray-900 leading-tight mb-1 text-sm capitalize">{item.name}</h3>
                                                <p className="text-gray-600 font-black text-sm">₹{Number(item.price).toFixed(2)}</p>
                                            </div>
                                            <button className="mt-3 w-full py-2 bg-gray-50 text-gray-800 font-bold rounded-xl text-xs transition-colors pointer-events-none border border-gray-100">
                                                + Add
                                            </button>
                                        </div>
                                    ))}
                                </div>
                            ) : (
                                <div className="flex flex-col items-center justify-center p-12 text-center bg-white rounded-2xl border border-dashed border-gray-200">
                                    <div className="w-16 h-16 rounded-full bg-orange-50 flex items-center justify-center text-3xl mb-3 text-orange-500">
                                        {isMenuLoading && !searchQuery ? '⏳' : '📦'}
                                    </div>
                                    <h3 className="text-lg font-bold text-gray-900 mb-1">
                                        {searchQuery ? 'No Matching Items' : isMenuLoading ? 'Loading Menu...' : 'Your Menu is Empty'}
                                    </h3>
                                    <p className="text-sm text-gray-500 max-w-sm mb-4">
                                        {searchQuery
                                            ? `No menu items found matching "${searchQuery}".`
                                            : isMenuLoading
                                                ? 'Please wait. Loading menu items...'
                                                : 'No items found in your inventory. Add items in Inventory Manager to begin billing.'}
                                    </p>
                                    {!searchQuery && !isMenuLoading && (
                                        <button
                                            onClick={() => onNavigate && onNavigate('inventory')}
                                            className="px-5 py-2.5 bg-orange-600 hover:bg-orange-700 text-white font-bold text-sm rounded-xl transition-all shadow-md cursor-pointer flex items-center gap-2"
                                        >
                                            ➕ Add Items in Inventory Manager
                                        </button>
                                    )}
                                </div>
                            )}
                        </>
                    ) : (
                        /* Complete Dine-In Visual Floor Plan (4-State Lifecycle) */
                        <TableGrid
                            selectedTable={selectedTable}
                            onSelectTable={handleSelectTable}
                            activeTicketId={activeTicketId}
                            refreshTrigger={refreshGridTrigger}
                            restaurantId={effectiveRestaurantId}
                            tables={tables}
                            tableCarts={tableCarts}
                            onPrintBill={handlePrintBill}
                            onSettleTable={handleOpenSplitModal}
                            onShiftTable={handleShiftTable}
                            onMergeTables={handleMergeTables}
                            onUnlockTable={handleUnlockTable}
                            onNavigate={isManager ? onNavigate : null}
                            taxSettings={taxSettings}
                        />
                    )}
                </div>
            </div>

            {/* RIGHT COLUMN: 30% Cart Component */}
            <Cart
                cart={cart}
                orderType={orderType}
                setOrderType={handleSetOrderType}
                selectedTable={selectedTable}
                setSelectedTable={setSelectedTable}
                tables={tables}
                updateQty={updateQty}
                accentText="text-orange-500"
                onPayAndPrint={handleOpenSplitModal}
                onHoldAndPrintSuccess={handleHoldAndPrintSuccess}
                onHoldAndPrintFailure={(err, ticketId) => { if (ticketId) setActiveTicketId(ticketId); setPrintStatus(`⚠️ KOT print failed/cancelled: ${err?.message || err || 'printer unreachable'}. Items not marked sent — try again.`); setTimeout(() => setPrintStatus(null), 6000); }}
                onKotPrintCancel={(ticketId) => { if (ticketId) setActiveTicketId(ticketId); setPrintStatus('⚠️ KOT print cancelled. Items not marked sent — try again.'); setTimeout(() => setPrintStatus(null), 6000); }}
                selectedPrinter={printerSettings?.kotPrinter || selectedPrinter}
                activeTicketId={activeTicketId}
                captain={captain}
                setCaptain={() => { /* Manager/Cashier only: captain selection removed, field stays current user */ }}
                autoPrintKot={printerSettings?.autoPrintKot !== false && printerSettings?.autoPrintKOT !== false}
                autoPrintKOT={printerSettings?.autoPrintKot !== false && printerSettings?.autoPrintKOT !== false}
                isTableLocked={isCurrentTableLocked}
                onPrintBill={() => handlePrintBill(null, null)}
                onOpenSplitModal={() => handleOpenSplitModal(null, null)}
                onUnlockTable={() => handleUnlockTable({ id: selectedTable, num: tableDisplayName(null, selectedTable) }, { ticket_id: activeTicketId })}
                onBrowseMenu={() => setView('menu')}
                deliveryPreOrders={deliveryPreOrders}
                onPackPreOrder={handlePackPreOrder}
                onUpdatePreOrderStatus={handleUpdatePreOrderStatus}
                onSettlePreOrder={handleSettlePreOrder}
                taxSettings={taxSettings}
            />

            <StaffAuditModal
                isOpen={showStaffAuditModal}
                onClose={() => setShowStaffAuditModal(false)}
                currentUser={currentUser}
            />

            <TaxSettingsModal
                isOpen={showTaxModal}
                onClose={() => setShowTaxModal(false)}
                restaurantId={effectiveRestaurantId}
                currentSettings={taxSettings}
                currentUser={currentUser}
                onSaved={(saved) => {
                    setTaxSettings(saved);
                    setPrintStatus(`⚙️ Tax settings updated (${saved.gstEnabled ? `CGST ${saved.cgstRate}% + SGST ${saved.sgstRate}%` : 'GST Off'}, Round-Off ${saved.roundOffEnabled ? 'ON' : 'OFF'})`);
                    setTimeout(() => setPrintStatus(null), 4000);
                }}
            />

            <ThreeDotSettingsModal
                isOpen={showThreeDotModal}
                initialTab={threeDotInitialTab}
                onClose={() => setShowThreeDotModal(false)}
                currentUser={currentUser}
                restaurantId={effectiveRestaurantId}
                licenseInfo={licenseInfo}
                profileSettings={profileSettings}
                printerSettings={printerSettings}
                onProfileSaved={(saved) => {
                    setProfileSettings(saved);
                    if (onLicenseRefresh) onLicenseRefresh();
                    setPrintStatus(`🏪 Profile updated: ${saved.restaurantName} (Synced to bills, QR & website)`);
                    setTimeout(() => setPrintStatus(null), 4000);
                }}
                onPrinterSaved={(saved) => {
                    setPrinterSettings(saved);
                    setPrintStatus(`🖨️ Printer settings saved (${saved.paperSize}, ${saved.copies}x)`);
                    setTimeout(() => setPrintStatus(null), 3500);
                }}
                onOpenSubscriptionPayment={() => onNavigate('subscription')}
                onStaffLogout={() => onNavigate('logout')}
                onRestaurantLoggedOut={() => onNavigate('device-logout')}
                hasOpenTables={occupiedCount > 0 || billPrintedCount > 0 || deliveryPreOrders.length > 0}
                lastSyncTime={lastSyncTime}
                lastErrorMsg={lastErrorMsg}
            />

            {/* Split Billing & Multi-Tender Modal */}
            {splitModalOpen && splitModalData && (
                <SplitPaymentModal
                    isOpen={splitModalOpen}
                    onClose={() => setSplitModalOpen(false)}
                    tableInfo={splitModalData.tableInfo}
                    cartItems={splitModalData.items}
                    subtotal={splitModalData.subtotal}
                    cgst={splitModalData.cgst}
                    sgst={splitModalData.sgst}
                    grandTotal={splitModalData.grandTotal}
                    taxSettings={taxSettings}
                    activeTicketId={splitModalData.ticketId}
                    captain={captain}
                    currentUser={currentUser}
                    onConfirmSettle={handleConfirmSettle}
                />
            )}

            {/* Hidden Off-screen Bill Print Preview (used when printing bill before settlement) */}
            {printPreviewTicket && !completedTicket && (
                <div className="fixed -left-[9999px] top-0">
                    <Receipt ticket={printPreviewTicket} />
                </div>
            )}

            {/* Thermal Receipt Preview Modal */}
            {completedTicket && (
                <div className="fixed inset-0 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4 z-50">
                    <div className="bg-white rounded-2xl shadow-2xl p-6 max-w-md w-full border border-gray-200 flex flex-col items-center max-h-[90vh] overflow-y-auto">
                        <div className="w-full flex justify-between items-center pb-3 border-b border-gray-100 mb-4">
                            <div className="flex items-center gap-2">
                                <span className="w-3 h-3 rounded-full bg-emerald-500 animate-pulse"></span>
                                <h3 className="font-bold text-gray-900 text-base">Payment Settled Successfully</h3>
                            </div>
                            <span className="text-xs font-semibold text-emerald-700 bg-emerald-50 px-2.5 py-1 rounded-full border border-emerald-200">
                                Paid & Closed
                            </span>
                        </div>

                        {/* Thermal Receipt Component */}
                        <div className="bg-gray-100 p-4 rounded-xl border border-gray-200 w-full flex justify-center overflow-x-auto">
                            <Receipt ticket={completedTicket} />
                        </div>

                        {/* Action Buttons */}
                        <div className="grid grid-cols-2 gap-3 w-full mt-4">
                            <button
                                type="button"
                                onClick={handlePrintReceipt}
                                className="py-3 px-4 bg-emerald-600 hover:bg-emerald-700 text-white font-bold rounded-xl text-sm transition-colors shadow-sm flex items-center justify-center gap-2 cursor-pointer"
                            >
                                🖨️ Print Receipt
                            </button>
                            <button
                                type="button"
                                onClick={handleNewOrder}
                                className="py-3 px-4 bg-gray-900 hover:bg-black text-white font-bold rounded-xl text-sm transition-colors shadow-sm flex items-center justify-center gap-2 cursor-pointer"
                            >
                                ➕ New Order (F2)
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}