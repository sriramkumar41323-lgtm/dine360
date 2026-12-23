import { formatDisplayTicketNumber } from './utils/ticketSequence';

export default function Receipt({ ticket }) {
    if (!ticket) return null;

    const {
        ticketId = 1,
        dailySeq = null,
        orderType = 'Dine-In',
        createdAt = null,
        cart = [],
        subtotal = 0,
        discount = 0,
        cgstRate = 2.5,
        sgstRate = 2.5,
        cgst = 0,
        sgst = 0,
        tax = 0,
        totalTax = 0,
        serviceCharge = 0,
        roundOff = 0,
        grandTotal = 0,
        restaurantName = 'Dine360 POS',
        restaurantAddress = '',
        restaurantPhone = '',
        gstin: gstinProp = '',
        fssai: fssaiProp = '',
        logoDataUrl: logoProp = '',
        billFooter = 'Thank you for dining with us! Please visit again',
        currency = '₹',
        paperSize = '80mm',
        tableNumber = '',
        captain = '',
        cashier = '',
        cashierName = '',
        manager = '',
        managerName = '',
        staffName = '',
        servedBy = '',
        paymentMethod = 'Cash'
    } = ticket;

    // Profile/settings may arrive flat on the ticket (current POS) or nested
    // under profile/settings/restaurantProfile; render each only if present.
    const profile = ticket.profile || ticket.settings || ticket.restaurantProfile || ticket.profileSettings || {};
    const gstin = gstinProp || profile.gstin || profile.gstIn || profile.gst_number || '';
    const fssai = fssaiProp || profile.fssai || profile.fssaiNumber || profile.fssai_number || '';
    const logoDataUrl = logoProp || profile.logoDataUrl || profile.logo_url || profile.logo || '';

    // Staff line: cashier/manager name when known; the old "CAPT:" captain
    // label is gone (captain, if that is all we have, shows as Served By).
    const staffDisplay = cashierName || cashier
        ? { label: 'CASHIER', name: cashierName || cashier }
        : managerName || manager
            ? { label: 'MANAGER', name: managerName || manager }
            : staffName || servedBy
                ? { label: 'STAFF', name: staffName || servedBy }
                : captain
                    ? { label: 'SERVED BY', name: captain }
                    : null;

    // CGST/SGST lines whenever tax is present, even if only a combined
    // tax total was passed (split it evenly).
    const combinedTax = Number(totalTax) || Number(tax) || 0;
    const displayCgst = Number(cgst) > 0 ? Number(cgst) : (Number(sgst) > 0 ? 0 : combinedTax / 2);
    const displaySgst = Number(sgst) > 0 ? Number(sgst) : (Number(cgst) > 0 ? 0 : combinedTax / 2);
    const hasTax = displayCgst > 0 || displaySgst > 0;

    const formattedDate = (() => {
        try {
            const dateObj = createdAt ? new Date(createdAt) : new Date();
            return dateObj.toLocaleString('en-IN', {
                timeZone: 'Asia/Kolkata',
                day: '2-digit',
                month: 'short',
                year: 'numeric',
                hour: '2-digit',
                minute: '2-digit',
                hour12: true
            });
        } catch {
            return String(createdAt || '');
        }
    })();

    const displayTicketNo = formatDisplayTicketNumber(ticketId, dailySeq);

    return (
        <div id="printable-receipt" className={`bg-white text-black p-4 font-mono text-xs mx-auto border border-gray-200 shadow-sm leading-tight select-text ${paperSize === '58mm' ? 'w-[220px]' : 'w-[300px]'}`}>
            {/* Header */}
            <div className="text-center space-y-1 mb-2">
                {logoDataUrl && (
                    <img src={logoDataUrl} alt={restaurantName} className="h-10 mx-auto object-contain mb-1" />
                )}
                <h2 className="font-extrabold text-base tracking-wider uppercase">{restaurantName}</h2>
                {restaurantAddress && <p className="text-[10px] text-gray-700 leading-tight">{restaurantAddress}</p>}
                {restaurantPhone && <p className="text-[10px] text-gray-700">Ph: {restaurantPhone}</p>}
                {gstin && <p className="text-[10px] font-bold text-gray-800">GSTIN: {gstin}</p>}
                {fssai && <p className="text-[10px] text-gray-700">FSSAI: {fssai}</p>}
            </div>

            <div className="text-center font-bold text-[10px] my-1">
                ----------------------------------------
            </div>

            {/* Ticket Metadata */}
            <div className="space-y-0.5 text-[11px]">
                <div className="flex justify-between font-bold">
                    <span>TICKET {displayTicketNo}</span>
                    <span>{orderType.toUpperCase()}</span>
                </div>
                {(tableNumber || staffDisplay) && (
                    <div className="flex justify-between font-bold text-black">
                        <span>{tableNumber ? `TABLE: ${tableNumber}` : ''}</span>
                        {staffDisplay && <span className="text-[10px]">{staffDisplay.label}: {staffDisplay.name}</span>}
                    </div>
                )}
                <div className="flex justify-between text-[10px] text-gray-600">
                    <span>DATE: {formattedDate}</span>
                </div>
                {paymentMethod && (
                    <div className="text-[10px] font-bold text-gray-800 pt-0.5">
                        PAID VIA: {paymentMethod}
                    </div>
                )}
            </div>

            <div className="text-center font-bold text-[10px] my-1">
                ----------------------------------------
            </div>

            {/* Item List Header */}
            <div className="flex justify-between font-bold text-[10px] uppercase mb-1">
                <span>ITEM</span>
                <span>QTY x PRICE</span>
                <span className="text-right">AMT</span>
            </div>

            {/* Item List */}
            <div className="space-y-1.5 border-b border-dashed border-black pb-2 mb-2">
                {cart.map((item, idx) => {
                    const itemTotal = (item.price * item.qty).toFixed(2);
                    return (
                        <div key={idx} className="space-y-0.5">
                            <div className="font-bold text-[11px] truncate">{item.name}</div>
                            <div className="flex justify-between text-[10px] text-gray-800">
                                <span>{item.qty} x {currency}{item.price}</span>
                                <span className="font-semibold">{currency}{itemTotal}</span>
                            </div>
                        </div>
                    );
                })}
            </div>

            {/* Totals */}
            <div className="space-y-1 text-[11px] pt-1">
                <div className="flex justify-between">
                    <span>Subtotal:</span>
                    <span>{currency}{Number(subtotal).toFixed(2)}</span>
                </div>
                {Number(discount) > 0 && (
                    <div className="flex justify-between text-[10px] text-gray-800">
                        <span>Discount:</span>
                        <span>-{currency}{Number(discount).toFixed(2)}</span>
                    </div>
                )}
                {hasTax && (
                    <>
                        <div className="flex justify-between text-[10px] text-gray-700">
                            <span>CGST ({Number(cgstRate)}%):</span>
                            <span>{currency}{displayCgst.toFixed(2)}</span>
                        </div>
                        <div className="flex justify-between text-[10px] text-gray-700">
                            <span>SGST ({Number(sgstRate)}%):</span>
                            <span>{currency}{displaySgst.toFixed(2)}</span>
                        </div>
                    </>
                )}
                {Number(serviceCharge) > 0 && (
                    <div className="flex justify-between text-[10px] text-gray-700">
                        <span>Service Charge:</span>
                        <span>{currency}{Number(serviceCharge).toFixed(2)}</span>
                    </div>
                )}
                {Number(roundOff) !== 0 && (
                    <div className="flex justify-between text-[10px] text-gray-700">
                        <span>Round-Off:</span>
                        <span>{Number(roundOff) > 0 ? `+${currency}${Number(roundOff).toFixed(2)}` : `-${currency}${Math.abs(Number(roundOff)).toFixed(2)}`}</span>
                    </div>
                )}
                <div className="text-center font-bold text-[10px] my-1">
                    ----------------------------------------
                </div>
                <div className="flex justify-between font-extrabold text-sm border-t border-b border-black py-1">
                    <span>GRAND TOTAL:</span>
                    <span>{currency}{Number(grandTotal).toFixed(2)}</span>
                </div>
            </div>

            {/* Footer */}
            <div className="text-center space-y-1 mt-4 pt-2 text-[10px]">
                <p className="font-bold">{billFooter || 'Thank you for dining with us! Please visit again'}</p>
                <div className="mt-2 text-[8px] text-gray-400">
                    Dine360 POS System
                </div>
            </div>

            {/* Print CSS block */}
            <style>{`
                @media print {
                    body * {
                        visibility: hidden !important;
                    }
                    #printable-receipt, #printable-receipt * {
                        visibility: visible !important;
                    }
                    #printable-receipt {
                        position: absolute !important;
                        left: 0 !important;
                        top: 0 !important;
                        width: ${paperSize === '58mm' ? '58mm' : '80mm'} !important;
                        margin: 0 !important;
                        padding: 8px !important;
                        border: none !important;
                        box-shadow: none !important;
                    }
                }
            `}</style>
        </div>
    );
}
