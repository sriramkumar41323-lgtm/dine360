import { useState } from 'react';
import { getNextDailyTicket } from '../utils/ticketSequence';
import { calculateBillTotals } from '../utils/taxSettings';

const ipcRenderer = typeof window !== 'undefined' && window.require ? window.require('electron').ipcRenderer : null;

// Menu names are often stored ALL-CAPS or all-lowercase; display them
// Title-Cased, but leave mixed-case names (e.g. "McAloo", "BBQ Wings") as-is.
function displayItemName(name) {
    const s = String(name || '').trim();
    if (!s) return s;
    if (s === s.toUpperCase() || s === s.toLowerCase()) {
        return s.toLowerCase().replace(/\b\w/g, c => c.toUpperCase());
    }
    return s;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default function Cart({
    cart = [],
    orderType = 'Dine-In',
    setOrderType,
    selectedTable,
    setSelectedTable,
    tables = [],
    updateQty,
    accentText = 'text-orange-500',
    onPayAndPrint,
    onHoldAndPrintSuccess,
    onHoldAndPrintFailure,
    onKotPrintCancel,
    autoPrintKot = true,
    selectedPrinter = '',
    activeTicketId = null,
    captain = 'Staff',
    setCaptain,
    isTableLocked = false,
    onPrintBill,
    onOpenSplitModal,
    onUnlockTable,
    onBrowseMenu,
    deliveryPreOrders = [],
    onPackPreOrder,
    onUpdatePreOrderStatus,
    onSettlePreOrder,
    taxSettings = null
}) {
    const [isProcessingHold, setIsProcessingHold] = useState(false);

    const totals = calculateBillTotals(cart, taxSettings);
    const {
        subtotal,
        cgstRate,
        sgstRate,
        cgst,
        sgst,
        serviceChargeRate,
        serviceCharge,
        roundOff,
        grandTotal
    } = totals;

    const currentTableObj = tables.find(t => t.id === selectedTable);
    const tableNumber = currentTableObj ? (currentTableObj.num || String(currentTableObj.id)) : (selectedTable ? `T-${selectedTable}` : (orderType || 'Takeaway'));
    // Display only: never show a raw UUID as the table name.
    const displayTableNumber = UUID_RE.test(String(tableNumber).trim()) || UUID_RE.test(String(tableNumber).replace(/^T-/i, '').trim())
        ? 'Selected'
        : tableNumber;
    const tableSection = currentTableObj?.section || (orderType === 'Takeaway' ? 'Takeaway Counter' : 'Main Dining');

    const unprintedItemsCount = cart.filter(i => !i.kot_printed || i.kot_printed === 0).length;
    const hasExistingKOT = cart.some(i => i.kot_printed === 1 || i.kot_printed === true);
    const [kotSendCount, setKotSendCount] = useState(0);
    const kotSequence = (hasExistingKOT ? 2 : 1) + kotSendCount;

    // Action button states mapping cashier workflow
    const hasItems = cart.length > 0;
    const hasUnsentItems = hasItems && unprintedItemsCount > 0;
    const allKotSent = hasItems && unprintedItemsCount === 0;
    const isBillPrinted = Boolean(isTableLocked);

    // Primary next-step conditional triggers (Available for both Dine-In and Takeaway)
    const isKotPrimary = Boolean((selectedTable || orderType === 'Takeaway' || orderType === 'Delivery') && hasUnsentItems && !isBillPrinted);
    const isPrintPrimary = Boolean(selectedTable && allKotSent && !isBillPrinted);
    const isSettlePrimary = Boolean(selectedTable && hasItems && isBillPrinted);

    // Send to Kitchen (Hold & Print KOT)
    const handleHoldAndPrintKOT = async () => {
        if (!cart || cart.length === 0) {
            alert("Cart is empty! Cannot send to kitchen.");
            return;
        }

        if (isTableLocked) {
            alert("Table is currently locked because the bill was already printed. Please unlock the table to add more items.");
            return;
        }

        const newKotItems = cart
            .filter(i => !i.kot_printed || i.kot_printed === 0)
            .map(i => (i.qty < 0 || i.is_cancellation)
                ? { ...i, name: `${i.name} (CANCEL ${Math.abs(i.qty)})`, price: 0, qty: Math.abs(i.qty) }
                : i);
        if (newKotItems.length === 0) {
            alert("All items in cart have already been sent to Kitchen (No duplicate KOT).");
            return;
        }

        if (isProcessingHold) return;
        setIsProcessingHold(true);

        const cartData = {
            orderType: orderType || 'Dine-In',
            order_type: orderType || 'Dine-In',
            tableNumber: tableNumber,
            table_number: tableNumber,
            selectedTable,
            subtotal,
            tax: cgst + sgst,
            cgstRate,
            sgstRate,
            roundOff,
            serviceCharge,
            grandTotal,
            grand_total: grandTotal,
            paymentMethod: 'Hold',
            payment_method: 'Hold',
            cartItems: cart,
            items: cart,
            status: 'open',
            totalPaid: 0,
            total_paid: 0,
            activeTicketId,
            captain: captain || 'Staff',
            kotNumber: kotSequence
        };

        try {
            let holdRes;
            if (activeTicketId) {
                // Update existing open ticket
                if (ipcRenderer && ipcRenderer.invoke) {
                    holdRes = await ipcRenderer.invoke('update-open-ticket', activeTicketId, cartData);
                } else if (window.electronAPI && window.electronAPI.updateOpenTicket) {
                    holdRes = await window.electronAPI.updateOpenTicket(activeTicketId, cartData);
                } else {
                    console.log('Web fallback update-open-ticket:', activeTicketId, cartData);
                    holdRes = { success: true, ticketId: activeTicketId };
                }
            } else {
                // Insert new held ticket
                if (ipcRenderer && ipcRenderer.invoke) {
                    holdRes = await ipcRenderer.invoke('hold-ticket', cartData);
                } else if (window.electronAPI && window.electronAPI.holdTicket) {
                    holdRes = await window.electronAPI.holdTicket(cartData);
                } else {
                    console.log('Web fallback hold-ticket:', cartData);
                    const next = getNextDailyTicket();
                    holdRes = { success: true, ticketId: next.dbTicketId, dailySeq: next.dailySeq };
                }
            }

            if (!holdRes || !holdRes.success) {
                alert(`Failed to hold/update ticket: ${holdRes?.error || 'Database error'}`);
                setIsProcessingHold(false);
                return;
            }

            const effectiveTicketId = holdRes.ticketId || activeTicketId;

            // Print KOT - ONLY newly added (unsent) items go to kitchen/bar printers
            const printPayload = {
                ...cartData,
                cartItems: newKotItems,
                items: newKotItems,
                ticketId: effectiveTicketId,
                activeTicketId: effectiveTicketId,
                captain: captain || 'Staff',
                kotNumber: kotSequence,
                isAddOn: hasExistingKOT
            };

            let printKotRes;
            if (!autoPrintKot) {
                printKotRes = { success: true, message: `KOT saved (${newKotItems.length} new item${newKotItems.length === 1 ? '' : 's'}, Auto-Print KOT OFF)` };
            } else if (ipcRenderer && ipcRenderer.invoke) {
                printKotRes = await ipcRenderer.invoke('print-kot', printPayload, selectedPrinter || undefined, hasExistingKOT);
            } else if (window.electronAPI && window.electronAPI.printKot) {
                printKotRes = await window.electronAPI.printKot(printPayload, selectedPrinter || undefined, hasExistingKOT);
            } else {
                console.log('Web fallback print-kot (new items only):', printPayload);
                printKotRes = { success: true, message: `KOT printed (${newKotItems.length} new item${newKotItems.length === 1 ? '' : 's'})` };
            }

            if (printKotRes && printKotRes.success === false) {
                if (printKotRes.cancelled && onKotPrintCancel) {
                    onKotPrintCancel(effectiveTicketId, printKotRes);
                } else if (onHoldAndPrintFailure) {
                    onHoldAndPrintFailure(printKotRes.error || 'KOT print failed', effectiveTicketId);
                }
                return;
            }

            setKotSendCount(c => c + 1);
            if (onHoldAndPrintSuccess) {
                onHoldAndPrintSuccess(cartData, effectiveTicketId, printKotRes);
            }
        } catch (err) {
            console.error('Error during Hold & Print KOT workflow:', err);
            if (onHoldAndPrintFailure) {
                onHoldAndPrintFailure(err);
            } else {
                alert(`Error: ${err.message || 'Workflow error'}`);
            }
        } finally {
            setIsProcessingHold(false);
        }
    };

    return (
        <div className="w-[30%] min-w-[320px] h-full bg-white flex flex-col shadow-[-4px_0_15px_rgba(0,0,0,0.05)] z-20">
            {/* Cart Header */}
            <div className="p-4 border-b border-gray-200 space-y-3">
                <div className="flex bg-gray-100 p-1 rounded-lg">
                    {["Dine-In", "Takeaway", "Delivery"].map(type => {
                        const isDelivery = type === 'Delivery';
                        const label = isDelivery ? 'Pre-Orders' : type;
                        const pendingPackCount = isDelivery ? deliveryPreOrders.filter(o => !o.isKotPrinted).length : 0;
                        const totalDeliveryCount = isDelivery ? deliveryPreOrders.length : 0;
                        return (
                            <button
                                key={type}
                                onClick={() => {
                                    if (setOrderType) setOrderType(type);
                                    if (type !== 'Dine-In' && onBrowseMenu) onBrowseMenu();
                                }}
                                className={`flex-1 py-1.5 text-xs font-bold rounded-md transition-all cursor-pointer flex items-center justify-center gap-1 ${orderType === type ? 'bg-white shadow text-gray-900' : 'text-gray-500 hover:text-gray-900'}`}
                            >
                                <span>{label}</span>
                                {isDelivery && totalDeliveryCount > 0 && (
                                    <span className={`px-1.5 py-0.2 rounded-full text-[10px] font-black ${
                                        pendingPackCount > 0
                                            ? 'bg-orange-500 text-white animate-pulse'
                                            : 'bg-emerald-600 text-white'
                                    }`}>
                                        {totalDeliveryCount}
                                    </span>
                                )}
                            </button>
                        );
                    })}
                </div>

                {/* Locked Table Header (No dropdown) */}
                {orderType === 'Dine-In' && (
                    <div className="space-y-2">
                        {selectedTable ? (
                            <div className="bg-slate-50 border border-slate-200 rounded-xl p-3 flex items-center justify-between shadow-2xs">
                                <div>
                                    <span className="text-[10px] font-bold text-gray-500 uppercase tracking-wider block">
                                        Selected Table
                                    </span>
                                    <h3 className="text-base font-black text-gray-900 leading-tight">
                                        Table {displayTableNumber.replace(/^Table\s+/i, '')} ({tableSection})
                                    </h3>
                                </div>
                                {activeTicketId ? (
                                    <span className="bg-amber-100 text-amber-900 border border-amber-300 px-2 py-0.5 rounded-full text-[10px] font-black">
                                        Ticket #{activeTicketId}
                                    </span>
                                ) : (
                                    <span className="bg-emerald-100 text-emerald-800 border border-emerald-300 px-2 py-0.5 rounded-full text-[10px] font-black">
                                        🟢 New Order
                                    </span>
                                )}
                            </div>
                        ) : (
                            <div className="bg-amber-50 border border-amber-200 text-amber-900 rounded-xl p-2.5 text-xs font-bold text-center">
                                ⚠️ No Table Selected
                            </div>
                        )}

                        {selectedTable && (
                            <div className="flex items-center justify-between text-xs pt-0.5 px-1">
                                <span className="font-bold text-gray-500">Staff:</span>
                                <span className="font-semibold text-gray-800">{captain || 'Staff'}</span>
                            </div>
                        )}
                    </div>
                )}
            </div>

            {/* Table Locked Banner if Bill Printed */}
            {isTableLocked && (
                <div className="bg-blue-50 border-y border-blue-200 px-4 py-2.5 flex items-center justify-between text-xs text-blue-900 animate-fade-in">
                    <div className="flex items-center gap-1.5 font-bold">
                        <span>🔒</span>
                        <span>Bill Printed • Table Locked</span>
                    </div>
                    <button
                        type="button"
                        onClick={onUnlockTable}
                        className="px-2 py-1 bg-blue-600 hover:bg-blue-700 text-white rounded text-[11px] font-bold cursor-pointer transition-colors"
                    >
                        Unlock
                    </button>
                </div>
            )}

            {/* Cart Body / Items Area */}
            <div className="flex-1 overflow-auto p-4">
                {/* Online Website Takeaway Pre-Orders Queue inside Delivery Section */}
                {orderType === 'Delivery' && (
                    <div className="mb-4 space-y-2.5">
                        <div className="flex items-center justify-between px-1">
                            <span className="text-[11px] font-black uppercase tracking-wider text-orange-600">
                                🛵 Website Takeaway Pre-Orders ({deliveryPreOrders.length})
                            </span>
                            <span className="text-[10px] font-semibold text-gray-400">Pack for Pickup</span>
                        </div>

                        {deliveryPreOrders.length === 0 ? (
                            <div className="p-4 rounded-xl border border-dashed border-gray-200 bg-gray-50 text-center text-xs text-gray-500">
                                No incoming website takeaway pre-orders right now.
                            </div>
                        ) : (
                            deliveryPreOrders.map(order => {
                                const timeStr = order.created_at
                                    ? new Date(order.created_at).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true })
                                    : '';
                                return (
                                    <div
                                        key={order.id}
                                        className={`p-3 rounded-xl border shadow-2xs space-y-2 ${
                                            order.isKotPrinted
                                                ? 'bg-emerald-50/60 border-emerald-300'
                                                : 'bg-amber-50/80 border-orange-300'
                                        }`}
                                    >
                                        <div className="flex items-start justify-between gap-2">
                                            <div className="min-w-0">
                                                <div className="flex items-center gap-1.5 flex-wrap">
                                                    {order.pickup_code && (
                                                        <span className="px-1.5 py-0.5 rounded bg-slate-900 text-amber-300 font-mono text-[10px] font-black">
                                                            {order.pickup_code}
                                                        </span>
                                                    )}
                                                    <span className="text-xs font-black text-gray-900 truncate">
                                                        {order.customer_name || order.table_name || 'Takeaway Customer'}
                                                    </span>
                                                    <span className={`px-1.5 py-0.5 rounded text-[10px] font-extrabold ${
                                                        order.status === 'Ready'
                                                            ? 'bg-emerald-100 text-emerald-800 border border-emerald-300'
                                                            : order.isKotPrinted || order.status === 'Preparing' || order.status === 'Accepted'
                                                                ? 'bg-blue-100 text-blue-800 border border-blue-300'
                                                                : 'bg-orange-100 text-orange-900 border border-orange-300 animate-pulse'
                                                    }`}>
                                                        {order.status === 'Ready'
                                                            ? '✅ Ready for Pickup'
                                                            : order.isKotPrinted || order.status === 'Preparing'
                                                                ? '🍳 Preparing'
                                                                : order.status === 'Accepted' || order.status === 'Confirmed'
                                                                    ? '👍 Accepted'
                                                                    : '⏳ Placed — New'}
                                                    </span>
                                                </div>
                                                <p className="text-[11px] text-gray-600 mt-0.5">
                                                    {order.customer_phone ? `📞 ${order.customer_phone}` : ''}
                                                    {order.customer_phone && order.table_name ? ' • ' : ''}
                                                    {order.table_name && !order.table_name.startsWith('Takeaway -') ? order.table_name : ''}
                                                    {timeStr ? ` • ${timeStr}` : ''}
                                                </p>
                                            </div>
                                            <span className="text-sm font-black text-orange-600 shrink-0">
                                                ₹{Number(order.total_amount || 0).toFixed(2)}
                                            </span>
                                        </div>

                                        {/* Items to Pack */}
                                        <div className="bg-white/90 rounded-lg border border-gray-200 p-2 space-y-1">
                                            {(order.items || []).map((it, idx) => (
                                                <div key={idx} className="flex items-center justify-between text-xs">
                                                    <span className="font-bold text-gray-800">
                                                        {it.qty}x {displayItemName(it.name)}
                                                    </span>
                                                    <span className="text-gray-500 font-semibold">
                                                        ₹{(Number(it.price || 0) * Number(it.qty || 1)).toFixed(2)}
                                                    </span>
                                                </div>
                                            ))}
                                        </div>

                                        <div className="grid grid-cols-3 gap-1.5 pt-0.5">
                                            <button
                                                type="button"
                                                onClick={() => onPackPreOrder && onPackPreOrder(order)}
                                                disabled={order.isKotPrinted}
                                                className={`py-1.5 px-2 rounded-lg text-[10px] font-bold transition-all cursor-pointer flex items-center justify-center gap-1 ${
                                                    order.isKotPrinted
                                                        ? 'bg-emerald-100 text-emerald-700 cursor-default'
                                                        : 'bg-orange-500 hover:bg-orange-600 text-white shadow-xs'
                                                }`}
                                            >
                                                {order.isKotPrinted ? '✓ KOT Sent' : '📦 Print KOT'}
                                            </button>
                                            <button
                                                type="button"
                                                onClick={() => onUpdatePreOrderStatus && onUpdatePreOrderStatus(order, order.status === 'Ready' ? 'Preparing' : 'Ready')}
                                                className={`py-1.5 px-2 rounded-lg text-[10px] font-bold transition-all cursor-pointer flex items-center justify-center gap-1 ${
                                                    order.status === 'Ready'
                                                        ? 'bg-blue-100 text-blue-800 border border-blue-200'
                                                        : 'bg-indigo-600 hover:bg-indigo-700 text-white shadow-xs'
                                                }`}
                                            >
                                                {order.status === 'Ready' ? '✅ Ready' : '🔔 Mark Ready'}
                                            </button>
                                            <button
                                                type="button"
                                                onClick={() => onSettlePreOrder && onSettlePreOrder(order)}
                                                className="py-1.5 px-2 rounded-lg text-[10px] font-bold bg-emerald-600 hover:bg-emerald-700 text-white shadow-xs transition-all cursor-pointer flex items-center justify-center gap-1"
                                            >
                                                💳 Picked Up
                                            </button>
                                        </div>
                                    </div>
                                );
                            })
                        )}
                    </div>
                )}

                {/* 1. Dine-In Empty State: No Table Selected */}
                {orderType === 'Dine-In' && !selectedTable ? (
                    <div className="h-full flex flex-col items-center justify-center p-6 text-center select-none">
                        <div className="w-16 h-16 rounded-2xl bg-orange-50 border border-orange-200 flex items-center justify-center text-3xl mb-3 shadow-2xs">
                            🍽️
                        </div>
                        <h4 className="text-sm font-bold text-gray-900 mb-1">Select a Table</h4>
                        <p className="text-xs text-gray-500 font-medium max-w-[210px] leading-relaxed">
                            Tap Dine In above and select a table to start ordering.
                        </p>
                    </div>
                ) : cart.length === 0 ? (
                    orderType === 'Delivery' && deliveryPreOrders.length > 0 ? null : (
                    /* 2. Table Selected but Cart has no items yet */
                    <div className="h-full flex flex-col items-center justify-center text-gray-400 font-medium gap-2 p-6 text-center select-none">
                        <span className="text-3xl">🛒</span>
                        <span className="text-sm font-bold text-gray-700">Cart is empty</span>
                        <span className="text-xs text-gray-400">Click items from menu to add</span>
                    </div>
                    )
                ) : (
                    /* 3. Cart Items List */
                    <div className="space-y-2.5">
                        {cart.map((item, index) => {
                            const isSent = Boolean(item.kot_printed === 1 || item.kot_printed === true);
                            const isCancel = Boolean(item.is_cancellation || item.qty < 0);
                            return (
                                <div
                                    key={item.cartKey || item.ticket_item_id || `${item.id}-${item.kot_printed}-${index}`}
                                    className={`flex justify-between items-center p-2.5 rounded-xl border transition-all ${isSent
                                        ? 'bg-emerald-50/40 border-emerald-200 text-gray-800'
                                        : isCancel
                                            ? 'bg-rose-50/60 border-rose-300 shadow-2xs text-gray-900'
                                            : 'bg-amber-50/50 border-amber-300 shadow-2xs text-gray-900'
                                    }`}
                                >
                                    <div className="flex-1 pr-2">
                                        <div className="flex items-center gap-1.5 flex-wrap mb-0.5">
                                            <h4 className="text-sm font-bold leading-tight">{displayItemName(item.name)}</h4>
                                            {isSent ? (
                                                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-extrabold bg-emerald-100 text-emerald-800 border border-emerald-300">
                                                    ✓ Sent (KOT)
                                                </span>
                                            ) : isCancel ? (
                                                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-extrabold bg-rose-100 text-rose-800 border border-rose-300 animate-pulse">
                                                    ⏳ Cancel {Math.abs(item.qty)} KOT (unsent)
                                                </span>
                                            ) : (
                                                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-extrabold bg-amber-100 text-amber-900 border border-amber-300 animate-pulse">
                                                    ⏳ New KOT
                                                </span>
                                            )}
                                        </div>
                                        <p className="text-xs text-gray-500 font-medium">₹{item.price}</p>
                                    </div>
                                    <div className="flex items-center gap-2.5">
                                        <div className="flex items-center bg-white rounded-lg p-0.5 border border-gray-200 shadow-2xs">
                                            <button
                                                type="button"
                                                disabled={isTableLocked}
                                                onClick={() => updateQty && updateQty(item, -1, index)}
                                                className="w-7 h-7 flex items-center justify-center bg-gray-50 rounded-md text-gray-900 font-bold hover:bg-gray-200 transition-colors cursor-pointer disabled:bg-gray-200 disabled:text-gray-600 disabled:cursor-not-allowed"
                                            >
                                                -
                                            </button>
                                            <span className="w-7 text-center text-sm font-bold text-gray-900">{item.qty}</span>
                                            <button
                                                type="button"
                                                disabled={isTableLocked}
                                                onClick={() => updateQty && updateQty(item, 1, index)}
                                                className="w-7 h-7 flex items-center justify-center bg-gray-50 rounded-md text-gray-900 font-bold hover:bg-gray-200 transition-colors cursor-pointer disabled:bg-gray-200 disabled:text-gray-600 disabled:cursor-not-allowed"
                                            >
                                                +
                                            </button>
                                        </div>
                                        <div className="w-16 text-right font-black text-gray-900 text-sm">
                                            ₹{(item.price * item.qty).toFixed(2)}
                                        </div>
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                )}
            </div>

            {/* Billing Summary & Action Buttons */}
            <div className="bg-gray-50 p-5 border-t border-gray-200 space-y-3">
                <div className="space-y-1.5 text-xs">
                    <div className="flex justify-between text-gray-600">
                        <span>Subtotal</span>
                        <span className="font-semibold text-gray-900">₹{subtotal.toFixed(2)}</span>
                    </div>
                    {(cgstRate > 0 || sgstRate > 0) && (
                        <>
                            <div className="flex justify-between text-gray-600">
                                <span>CGST ({cgstRate}%)</span>
                                <span className="font-semibold text-gray-900">₹{cgst.toFixed(2)}</span>
                            </div>
                            <div className="flex justify-between text-gray-600">
                                <span>SGST ({sgstRate}%)</span>
                                <span className="font-semibold text-gray-900">₹{sgst.toFixed(2)}</span>
                            </div>
                        </>
                    )}
                    {serviceCharge > 0 && (
                        <div className="flex justify-between text-gray-600">
                            <span>Service Charge ({serviceChargeRate}%)</span>
                            <span className="font-semibold text-gray-900">₹{serviceCharge.toFixed(2)}</span>
                        </div>
                    )}
                    {roundOff !== 0 && (
                        <div className="flex justify-between text-gray-500">
                            <span>Round-Off</span>
                            <span className="font-semibold">{roundOff > 0 ? `+₹${roundOff.toFixed(2)}` : `-₹${Math.abs(roundOff).toFixed(2)}`}</span>
                        </div>
                    )}
                    <div className="border-t border-gray-200 pt-2 flex justify-between text-lg font-black text-gray-900">
                        <span>Grand Total</span>
                        <span className="text-orange-600">₹{grandTotal.toFixed(2)}</span>
                    </div>
                </div>

                {/* Conditional Action Buttons with Strict Visual Hierarchy */}
                {orderType === 'Dine-In' ? (
                    <div className="space-y-2 pt-1">
                        {/* 1. Send to Kitchen (KOT): Highlighted Bright Orange if items unsent */}
                        <button
                            type="button"
                            onClick={handleHoldAndPrintKOT}
                            disabled={!isKotPrimary || isProcessingHold}
                            className={`w-full py-3 text-sm font-black rounded-xl transition-all flex items-center justify-center gap-2 ${
                                isKotPrimary
                                    ? 'bg-orange-500 hover:bg-orange-600 text-white shadow-md ring-2 ring-orange-300 cursor-pointer animate-pulse-subtle'
                                    : 'bg-gray-200 text-gray-600 border border-gray-300 cursor-not-allowed'
                            }`}
                            title={isKotPrimary ? 'Send new items to Kitchen (KOT)' : 'No unsent items in cart'}
                        >
                            {isProcessingHold ? (
                                <span>⏳ Routing to Kitchen & Bar...</span>
                            ) : (
                                <span>📝 Send to Kitchen (KOT {unprintedItemsCount > 0 ? `+${unprintedItemsCount}` : ''})</span>
                            )}
                        </button>

                        <div className="grid grid-cols-2 gap-2">
                            {/* 2. Print Bill: Highlighted if KOT is sent & bill not yet printed */}
                            <button
                                type="button"
                                onClick={onPrintBill}
                                disabled={!isPrintPrimary}
                                className={`py-2.5 text-xs font-bold rounded-xl transition-all flex items-center justify-center gap-1.5 ${
                                    isPrintPrimary
                                        ? 'bg-blue-600 hover:bg-blue-700 text-white shadow-md ring-2 ring-blue-300 font-black cursor-pointer'
                                        : 'bg-gray-200 text-gray-600 border border-gray-300 cursor-not-allowed'
                                }`}
                                title={isPrintPrimary ? 'Print bill check for customer' : 'Send KOT first before printing bill'}
                            >
                                🧾 Print Bill
                            </button>

                            {/* 3. Settle: Highlighted Bright Green if Bill is printed */}
                            <button
                                type="button"
                                onClick={onOpenSplitModal}
                                disabled={!isSettlePrimary}
                                className={`py-2.5 text-xs font-bold rounded-xl transition-all flex items-center justify-center gap-1.5 ${
                                    isSettlePrimary
                                        ? 'bg-emerald-600 hover:bg-emerald-700 text-white shadow-md ring-2 ring-emerald-300 font-black cursor-pointer'
                                        : 'bg-gray-200 text-gray-600 border border-gray-300 cursor-not-allowed'
                                }`}
                                title={isSettlePrimary ? 'Settle payment' : 'Print bill before settling'}
                            >
                                💳 Settle
                            </button>
                        </div>
                    </div>
                ) : (
                    /* Takeaway / Quick Order */
                    <div className="space-y-2 pt-1">
                        {/* 1. Takeaway KOT: Send to Kitchen */}
                        <button
                            type="button"
                            onClick={handleHoldAndPrintKOT}
                            disabled={!isKotPrimary || isProcessingHold}
                            className={`w-full py-2.5 text-xs font-black rounded-xl transition-all flex items-center justify-center gap-1.5 ${
                                isKotPrimary
                                    ? 'bg-orange-500 hover:bg-orange-600 text-white shadow-md ring-2 ring-orange-300 cursor-pointer animate-pulse-subtle'
                                    : 'bg-gray-200 text-gray-600 border border-gray-300 cursor-not-allowed'
                            }`}
                            title={isKotPrimary ? 'Send Takeaway items to Kitchen (KOT)' : 'No new items to send to Kitchen'}
                        >
                            {isProcessingHold ? (
                                <span>⏳ Routing Takeaway to Kitchen...</span>
                            ) : (
                                <span>📝 Send Takeaway to Kitchen (KOT {unprintedItemsCount > 0 ? `+${unprintedItemsCount}` : ''})</span>
                            )}
                        </button>

                        {/* 2. Takeaway Settle */}
                        <button
                            type="button"
                            onClick={onOpenSplitModal}
                            disabled={cart.length === 0}
                            className="w-full py-3 bg-emerald-600 hover:bg-emerald-700 disabled:bg-gray-400 disabled:cursor-not-allowed text-white text-sm font-black rounded-xl shadow-md transition-all flex items-center justify-center gap-2 cursor-pointer"
                        >
                            💳 Pay & Settle Order
                        </button>
                    </div>
                )}
            </div>
        </div>
    );
}
