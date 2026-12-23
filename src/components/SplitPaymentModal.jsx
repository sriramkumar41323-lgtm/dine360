import { useState, useEffect, useRef } from 'react';
import { calculateBillTotals } from '../utils/taxSettings';
import { verifyManagerApproval } from '../utils/authService';

export default function SplitPaymentModal({
    isOpen,
    onClose,
    tableInfo,
    cartItems = [],
    subtotal = 0,
    cgst = 0,
    sgst = 0,
    grandTotal = 0,
    taxSettings = null,
    activeTicketId = null,
    captain = '',
    // POS must pass currentUser={{ name, role: 'cashier' | 'manager', user_id }}
    // for the cashier-discount manager-PIN gate below to activate.
    currentUser = null,
    onConfirmSettle
}) {
    const [discountMode, setDiscountMode] = useState('amt'); // 'amt' | 'pct'
    const [discountInput, setDiscountInput] = useState('');

    const rawItemsSub = (cartItems || []).reduce((s, i) => s + ((Number(i.price ?? i.price_at_time ?? 0)) * (Number(i.qty ?? i.quantity ?? 1))), 0) || subtotal;
    const rawDisc = parseFloat(discountInput) || 0;
    const discountAmount = discountMode === 'pct'
        ? Math.min(rawItemsSub, (rawItemsSub * Math.max(0, Math.min(100, rawDisc))) / 100)
        : Math.min(rawItemsSub, Math.max(0, rawDisc));

    const computed = cartItems.length > 0
        ? calculateBillTotals(cartItems, taxSettings, discountAmount)
        : {
            subtotal,
            discountAmount,
            cgstRate: 2.5,
            sgstRate: 2.5,
            cgst,
            sgst,
            serviceCharge: 0,
            roundOff: Math.round(grandTotal) - grandTotal,
            grandTotal: Math.round(grandTotal)
        };

    const totalDue = computed.grandTotal;

    const [cashAmount, setCashAmount] = useState('');
    const [upiAmount, setUpiAmount] = useState('');
    const [cardAmount, setCardAmount] = useState('');
    const [otherAmount, setOtherAmount] = useState('');
    const [tipAmount, setTipAmount] = useState('');
    const [selectedCaptain, setSelectedCaptain] = useState(captain || 'Captain Ramesh');
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [managerPin, setManagerPin] = useState('');
    const [discountApprovedFor, setDiscountApprovedFor] = useState(null); // discount ₹ amount approved
    const [discountApprovedBy, setDiscountApprovedBy] = useState('');
    const [approvalError, setApprovalError] = useState('');

    const needsManagerApproval = Boolean(currentUser) && currentUser?.role !== 'manager' && discountAmount > 0;
    const discountApproved = !needsManagerApproval || discountApprovedFor === discountAmount;

    // Latest tender values + previous total, so a discount/total change can
    // rebalance the tenders the cashier already entered instead of wiping
    // them back to 100% cash.
    const tendersRef = useRef({ cash: '', upi: '', card: '', other: '' });
    tendersRef.current = { cash: cashAmount, upi: upiAmount, card: cardAmount, other: otherAmount };
    const prevTotalRef = useRef(null);

    useEffect(() => {
        if (isOpen) {
            setDiscountInput('');
            setDiscountMode('amt');
            setSelectedCaptain(captain || 'Captain Ramesh');
            setCashAmount('');
            setUpiAmount('');
            setCardAmount('');
            setOtherAmount('');
            setTipAmount('');
            setManagerPin('');
            setDiscountApprovedFor(null);
            setDiscountApprovedBy('');
            setApprovalError('');
            prevTotalRef.current = null;
        }
    }, [isOpen, captain]);

    useEffect(() => {
        if (!isOpen) return;
        const fmt = (n) => String(Math.round(n * 100) / 100);
        const cur = {
            cash: parseFloat(tendersRef.current.cash) || 0,
            upi: parseFloat(tendersRef.current.upi) || 0,
            card: parseFloat(tendersRef.current.card) || 0,
            other: parseFloat(tendersRef.current.other) || 0
        };
        const tendered = cur.cash + cur.upi + cur.card + cur.other;
        const prevTotal = prevTotalRef.current;
        prevTotalRef.current = totalDue;

        if (prevTotal === null || tendered === 0) {
            // Fresh open (or everything cleared): default to full cash.
            setCashAmount(fmt(totalDue));
            if (prevTotal === null) {
                setUpiAmount('');
                setCardAmount('');
                setOtherAmount('');
            }
            return;
        }
        if (prevTotal === totalDue) return;

        if (tendered > totalDue) {
            // Total dropped (e.g. discount added): take the excess off cash
            // first (it is the change-able tender), then other/card/upi,
            // preserving the split the cashier entered.
            let excess = tendered - totalDue;
            const next = { ...cur };
            for (const key of ['cash', 'other', 'card', 'upi']) {
                const cut = Math.min(next[key], excess);
                next[key] -= cut;
                excess -= cut;
                if (excess <= 0.005) break;
            }
            setCashAmount(next.cash > 0 ? fmt(next.cash) : '');
            setUpiAmount(next.upi > 0 ? fmt(next.upi) : '');
            setCardAmount(next.card > 0 ? fmt(next.card) : '');
            setOtherAmount(next.other > 0 ? fmt(next.other) : '');
        } else if (tendered < totalDue && tendered >= prevTotal - 0.005) {
            // Was fully paid and total rose (discount removed/reduced):
            // add only the difference to cash, keep the rest of the split.
            setCashAmount(fmt(cur.cash + (totalDue - tendered)));
        }
        // Partial payment that is still partial: leave tenders untouched;
        // the remaining-balance bar shows what is left.
    }, [isOpen, totalDue]);

    if (!isOpen) return null;

    const cash = parseFloat(cashAmount) || 0;
    const upi = parseFloat(upiAmount) || 0;
    const card = parseFloat(cardAmount) || 0;
    const other = parseFloat(otherAmount) || 0;
    const tip = parseFloat(tipAmount) || 0;

    const totalTendered = cash + upi + card + other;
    const remainingBalance = Math.max(0, totalDue - totalTendered);
    const changeDue = Math.max(0, totalTendered - totalDue);

    const isFullyPaid = totalTendered >= totalDue;

    // Presets
    const handleSetFull = (type) => {
        setCashAmount(type === 'cash' ? String(totalDue) : '');
        setUpiAmount(type === 'upi' ? String(totalDue) : '');
        setCardAmount(type === 'card' ? String(totalDue) : '');
        setOtherAmount('');
    };

    const handleSplit5050 = (type1, type2) => {
        const half = Math.round(totalDue / 2);
        const otherHalf = totalDue - half;

        setCashAmount(type1 === 'cash' ? String(half) : (type2 === 'cash' ? String(otherHalf) : ''));
        setUpiAmount(type1 === 'upi' ? String(half) : (type2 === 'upi' ? String(otherHalf) : ''));
        setCardAmount(type1 === 'card' ? String(half) : (type2 === 'card' ? String(otherHalf) : ''));
        setOtherAmount('');
    };

    const handleVerifyManagerPin = async () => {
        setApprovalError('');
        try {
            const auth = await verifyManagerApproval(managerPin);
            if (!auth?.success) {
                setApprovalError(auth?.error || 'Invalid Manager PIN.');
                return;
            }
            setDiscountApprovedFor(discountAmount);
            setDiscountApprovedBy(auth.manager?.name || 'Manager');
            setManagerPin('');
        } catch (err) {
            setApprovalError(err?.message || 'Manager approval failed.');
        }
    };

    const handleSubmit = async (e) => {
        e.preventDefault();
        if (!discountApproved) {
            alert('Manager approval required: enter a manager PIN to approve this discount.');
            return;
        }
        if (!isFullyPaid) {
            alert(`Payment incomplete! Remaining balance: ₹${remainingBalance.toFixed(2)}`);
            return;
        }

        setIsSubmitting(true);

        // Build human-readable multi-tender summary string
        const parts = [];
        if (cash > 0) parts.push(`Cash: ₹${cash.toFixed(2)}`);
        if (upi > 0) parts.push(`UPI: ₹${upi.toFixed(2)}`);
        if (card > 0) parts.push(`Card: ₹${card.toFixed(2)}`);
        if (other > 0) parts.push(`Other: ₹${other.toFixed(2)}`);
        const paymentSummary = parts.length > 1 ? `Split: ${parts.join(', ')}` : (parts[0] || 'Cash');

        const tenderDetails = {
            paymentSummary,
            cash,
            upi,
            card,
            other,
            tip,
            totalTendered,
            changeDue,
            captain: selectedCaptain,
            discountApprovedBy: discountApprovedBy || undefined,
            subtotal: computed.subtotal,
            discount: computed.discountAmount,
            cgstRate: computed.cgstRate,
            sgstRate: computed.sgstRate,
            cgst: computed.cgst,
            sgst: computed.sgst,
            tax: computed.taxTotal ?? (computed.cgst + computed.sgst),
            serviceCharge: computed.serviceCharge || 0,
            roundOff: computed.roundOff || 0,
            grandTotal: totalDue
        };

        try {
            await onConfirmSettle(tenderDetails);
        } finally {
            setIsSubmitting(false);
        }
    };

    return (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4 z-50 animate-fade-in">
            <div className="bg-white rounded-2xl shadow-2xl max-w-xl w-full border border-gray-200 overflow-hidden flex flex-col max-h-[92vh]">
                {/* Modal Header */}
                <div className="bg-gradient-to-r from-slate-900 to-slate-800 text-white p-5 flex justify-between items-center">
                    <div>
                        <div className="flex items-center gap-2">
                            <span className="text-xl">💳</span>
                            <h2 className="text-lg font-bold">Split Billing & Multi-Tender Settlement</h2>
                        </div>
                        <p className="text-xs text-slate-300 mt-0.5">
                            Table: <strong className="text-amber-400 font-bold">{tableInfo?.num || tableInfo?.name || 'Selected'}</strong>
                            {activeTicketId ? ` • Ticket #${activeTicketId}` : ''}
                        </p>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        className="text-slate-400 hover:text-white p-1 rounded-lg hover:bg-slate-700/50 transition-colors cursor-pointer text-lg"
                    >
                        ✕
                    </button>
                </div>

                <div className="p-6 overflow-y-auto flex-1 space-y-5">
                    {/* Amount Banner */}
                    <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 flex flex-wrap justify-between items-center gap-3">
                        <div>
                            <span className="text-xs font-bold uppercase tracking-wider text-slate-500">Grand Total Due</span>
                            <div className="text-3xl font-black text-slate-900">₹{totalDue.toFixed(2)}</div>
                            <div className="text-xs text-slate-500">
                                Sub: ₹{computed.subtotal.toFixed(2)}
                                {computed.discountAmount > 0 ? ` - Disc: ₹${computed.discountAmount.toFixed(2)}` : ''}
                                {computed.taxTotal > 0 ? ` + GST (${computed.cgstRate + computed.sgstRate}%): ₹${computed.taxTotal.toFixed(2)}` : ''}
                                {computed.serviceCharge > 0 ? ` + Svc: ₹${computed.serviceCharge.toFixed(2)}` : ''}
                                {computed.roundOff !== 0 ? ` (Round: ${computed.roundOff > 0 ? '+' : ''}₹${computed.roundOff.toFixed(2)})` : ''}
                                {' '}• {cartItems.length} items
                            </div>
                        </div>
                        <div className="flex items-center gap-3">
                            <div>
                                <span className="text-[11px] font-bold text-slate-500 block mb-1">Discount (Optional)</span>
                                <div className="flex items-center bg-white border border-slate-300 rounded-lg overflow-hidden">
                                    <button
                                        type="button"
                                        onClick={() => setDiscountMode(m => m === 'amt' ? 'pct' : 'amt')}
                                        className="px-2 py-1.5 bg-slate-100 text-xs font-black text-slate-700 border-r border-slate-300 cursor-pointer"
                                        title="Switch between ₹ and %"
                                    >
                                        {discountMode === 'pct' ? '%' : '₹'}
                                    </button>
                                    <input
                                        type="number"
                                        min="0"
                                        step="1"
                                        value={discountInput}
                                        onChange={(e) => setDiscountInput(e.target.value)}
                                        placeholder="0"
                                        className="w-16 px-2 py-1 text-xs font-bold text-slate-900 outline-hidden"
                                    />
                                </div>
                            </div>
                            <div className="text-right">
                                <span className="text-xs font-bold text-slate-500 block">Staff / Server</span>
                                <select
                                    value={selectedCaptain}
                                    onChange={(e) => setSelectedCaptain(e.target.value)}
                                    className="mt-1 bg-white border border-slate-300 rounded-lg text-xs font-bold py-1.5 px-2.5 text-slate-800 focus:ring-2 focus:ring-orange-500"
                                >
                                    <option value="Captain Ramesh">Captain Ramesh</option>
                                    <option value="Captain Suresh">Captain Suresh</option>
                                    <option value="Captain Priya">Captain Priya</option>
                                    <option value="Captain Rajesh">Captain Rajesh</option>
                                    <option value="Cashier">Cashier</option>
                                </select>
                            </div>
                        </div>
                    </div>

                    {/* Cashier discount: manager PIN approval (only when POS passes currentUser) */}
                    {needsManagerApproval && (
                        <div className={`rounded-xl border p-3 flex flex-wrap items-center gap-2 ${discountApproved ? 'bg-emerald-50 border-emerald-300' : 'bg-amber-50 border-amber-300'}`}>
                            {discountApproved ? (
                                <span className="text-xs font-bold text-emerald-800">
                                    ✓ Discount ₹{discountAmount.toFixed(2)} approved by {discountApprovedBy || 'Manager'}
                                </span>
                            ) : (
                                <>
                                    <span className="text-xs font-bold text-amber-900">
                                        🔒 Manager approval needed for ₹{discountAmount.toFixed(2)} discount:
                                    </span>
                                    <input
                                        type="password"
                                        inputMode="numeric"
                                        value={managerPin}
                                        onChange={(e) => setManagerPin(e.target.value)}
                                        placeholder="Manager PIN"
                                        className="w-28 px-2 py-1.5 bg-white border border-amber-300 rounded-lg text-xs font-bold text-slate-900 outline-hidden"
                                    />
                                    <button
                                        type="button"
                                        onClick={handleVerifyManagerPin}
                                        disabled={!managerPin}
                                        className="px-3 py-1.5 bg-amber-600 hover:bg-amber-700 disabled:bg-gray-400 text-white rounded-lg text-xs font-bold cursor-pointer disabled:cursor-not-allowed"
                                    >
                                        Approve
                                    </button>
                                    {approvalError && <span className="text-xs font-bold text-red-700">{approvalError}</span>}
                                </>
                            )}
                        </div>
                    )}

                    {/* Quick Presets */}
                    <div>
                        <label className="text-xs font-bold text-slate-600 uppercase tracking-wider block mb-2">
                            ⚡ Quick Split Presets
                        </label>
                        <div className="grid grid-cols-5 gap-2">
                            <button
                                type="button"
                                onClick={() => handleSetFull('cash')}
                                className="py-2 px-1 text-center bg-white hover:bg-emerald-50 hover:border-emerald-300 border border-slate-200 rounded-lg text-xs font-bold text-slate-700 transition-all cursor-pointer"
                            >
                                💵 100% Cash
                            </button>
                            <button
                                type="button"
                                onClick={() => handleSetFull('upi')}
                                className="py-2 px-1 text-center bg-white hover:bg-indigo-50 hover:border-indigo-300 border border-slate-200 rounded-lg text-xs font-bold text-slate-700 transition-all cursor-pointer"
                            >
                                📱 100% UPI
                            </button>
                            <button
                                type="button"
                                onClick={() => handleSetFull('card')}
                                className="py-2 px-1 text-center bg-white hover:bg-blue-50 hover:border-blue-300 border border-slate-200 rounded-lg text-xs font-bold text-slate-700 transition-all cursor-pointer"
                            >
                                💳 100% Card
                            </button>
                            <button
                                type="button"
                                onClick={() => handleSplit5050('cash', 'upi')}
                                className="py-2 px-1 text-center bg-white hover:bg-amber-50 hover:border-amber-300 border border-slate-200 rounded-lg text-xs font-bold text-slate-700 transition-all cursor-pointer"
                            >
                                ⚡ 50 Cash / 50 UPI
                            </button>
                            <button
                                type="button"
                                onClick={() => handleSplit5050('card', 'upi')}
                                className="py-2 px-1 text-center bg-white hover:bg-amber-50 hover:border-amber-300 border border-slate-200 rounded-lg text-xs font-bold text-slate-700 transition-all cursor-pointer"
                            >
                                ⚡ 50 Card / 50 UPI
                            </button>
                        </div>
                    </div>

                    {/* Multi-Tender Inputs */}
                    <div>
                        <label className="text-xs font-bold text-slate-600 uppercase tracking-wider block mb-2">
                            Tender Breakdown
                        </label>
                        <div className="grid grid-cols-2 gap-3">
                            <div className="bg-white p-3 rounded-xl border border-slate-200 focus-within:border-emerald-500 focus-within:ring-2 focus-within:ring-emerald-200 transition-all">
                                <label className="flex items-center gap-1.5 text-xs font-bold text-emerald-700 mb-1">
                                    <span>💵 Cash (₹)</span>
                                </label>
                                <input
                                    type="number"
                                    min="0"
                                    step="1"
                                    value={cashAmount}
                                    onChange={(e) => setCashAmount(e.target.value)}
                                    placeholder="0.00"
                                    className="w-full text-lg font-black text-slate-900 bg-transparent outline-hidden"
                                />
                            </div>

                            <div className="bg-white p-3 rounded-xl border border-slate-200 focus-within:border-indigo-500 focus-within:ring-2 focus-within:ring-indigo-200 transition-all">
                                <label className="flex items-center gap-1.5 text-xs font-bold text-indigo-700 mb-1">
                                    <span>📱 UPI / QR (₹)</span>
                                </label>
                                <input
                                    type="number"
                                    min="0"
                                    step="1"
                                    value={upiAmount}
                                    onChange={(e) => setUpiAmount(e.target.value)}
                                    placeholder="0.00"
                                    className="w-full text-lg font-black text-slate-900 bg-transparent outline-hidden"
                                />
                            </div>

                            <div className="bg-white p-3 rounded-xl border border-slate-200 focus-within:border-blue-500 focus-within:ring-2 focus-within:ring-blue-200 transition-all">
                                <label className="flex items-center gap-1.5 text-xs font-bold text-blue-700 mb-1">
                                    <span>💳 Credit / Debit Card (₹)</span>
                                </label>
                                <input
                                    type="number"
                                    min="0"
                                    step="1"
                                    value={cardAmount}
                                    onChange={(e) => setCardAmount(e.target.value)}
                                    placeholder="0.00"
                                    className="w-full text-lg font-black text-slate-900 bg-transparent outline-hidden"
                                />
                            </div>

                            <div className="bg-white p-3 rounded-xl border border-slate-200 focus-within:border-slate-500 focus-within:ring-2 focus-within:ring-slate-200 transition-all">
                                <label className="flex items-center gap-1.5 text-xs font-bold text-slate-700 mb-1">
                                    <span>💼 Other / Voucher (₹)</span>
                                </label>
                                <input
                                    type="number"
                                    min="0"
                                    step="1"
                                    value={otherAmount}
                                    onChange={(e) => setOtherAmount(e.target.value)}
                                    placeholder="0.00"
                                    className="w-full text-lg font-black text-slate-900 bg-transparent outline-hidden"
                                />
                            </div>
                        </div>
                    </div>

                    {/* Calculation Summary Bar */}
                    <div className="bg-slate-900 text-white rounded-xl p-4 space-y-2">
                        <div className="flex justify-between text-xs text-slate-400">
                            <span>Total Tendered:</span>
                            <span className="font-bold text-white text-sm">₹{totalTendered.toFixed(2)}</span>
                        </div>

                        {remainingBalance > 0 ? (
                            <div className="flex justify-between items-center bg-red-950/70 border border-red-800 p-2.5 rounded-lg">
                                <span className="text-xs font-bold text-red-300">Remaining Balance:</span>
                                <span className="text-base font-black text-red-400 animate-pulse">
                                    ₹{remainingBalance.toFixed(2)}
                                </span>
                            </div>
                        ) : (
                            <div className="flex justify-between items-center bg-emerald-950/70 border border-emerald-800 p-2.5 rounded-lg">
                                <span className="text-xs font-bold text-emerald-300">
                                    {changeDue > 0 ? 'Change Due to Customer:' : 'Payment Status:'}
                                </span>
                                <span className="text-base font-black text-emerald-400">
                                    {changeDue > 0 ? `₹${changeDue.toFixed(2)}` : '✓ Exact Paid in Full'}
                                </span>
                            </div>
                        )}
                    </div>
                </div>

                {/* Modal Footer Actions */}
                <div className="p-4 bg-gray-50 border-t border-gray-200 flex gap-3">
                    <button
                        type="button"
                        onClick={onClose}
                        className="py-3 px-4 bg-white border border-gray-300 hover:bg-gray-100 text-gray-700 font-bold rounded-xl text-sm transition-colors cursor-pointer"
                    >
                        Cancel (Esc)
                    </button>
                    <button
                        type="button"
                        onClick={handleSubmit}
                        disabled={!isFullyPaid || isSubmitting || !discountApproved}
                        className="flex-1 py-3 px-4 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 disabled:cursor-not-allowed text-white font-black rounded-xl text-sm transition-all shadow-md flex items-center justify-center gap-2 cursor-pointer"
                    >
                        {isSubmitting ? (
                            <span>⏳ Settling & Printing Receipt...</span>
                        ) : (
                            <span>✓ Confirm Settle & Print Receipt</span>
                        )}
                    </button>
                </div>
            </div>
        </div>
    );
}
