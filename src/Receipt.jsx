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
        serviceCharge = 0,
        roundOff = 0,
        grandTotal = 0,
        restaurantName = 'Dine360 POS',
        restaurantAddress = '',
        restaurantPhone = '',
        gstin = '',
        fssai = '',
        logoDataUrl = '',
        billFooter = 'Thank you for dining with us! Please visit again',
        currency = '₹',
        paperSize = '80mm',
        tableNumber = '',
        captain = '',
        paymentMethod = 'Cash'
    } = ticket;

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
                {tableNumber && (
                    <div className="flex justify-between font-bold text-black">
                        <span>TABLE: {tableNumber}</span>
                        {captain && <span className="text-[10px]">CAPT: {captain}</span>}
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
                                <span>{item.qty} x ₹{item.price}</span>
                                <span className="font-semibold">₹{itemTotal}</span>
                            </div>
                        </div>
                    );
                })}
            </div>

            {/* Totals */}
            <div className="space-y-1 text-[11px] pt-1">
                <div className="flex justify-between">
                    <span>Subtotal:</span>
                    <span>₹{Number(subtotal).toFixed(2)}</span>
                </div>
                {Number(discount) > 0 && (
                    <div className="flex justify-between text-[10px] text-gray-800">
                        <span>Discount:</span>
                        <span>-₹{Number(discount).toFixed(2)}</span>
                    </div>
                )}
                {(Number(cgst) > 0 || Number(sgst) > 0) && (
                    <>
                        <div className="flex justify-between text-[10px] text-gray-700">
                            <span>CGST ({Number(cgstRate)}%):</span>
                            <span>₹{Number(cgst).toFixed(2)}</span>
                        </div>
                        <div className="flex justify-between text-[10px] text-gray-700">
                            <span>SGST ({Number(sgstRate)}%):</span>
                            <span>₹{Number(sgst).toFixed(2)}</span>
                        </div>
                    </>
                )}
                {Number(serviceCharge) > 0 && (
                    <div className="flex justify-between text-[10px] text-gray-700">
                        <span>Service Charge:</span>
                        <span>₹{Number(serviceCharge).toFixed(2)}</span>
                    </div>
                )}
                {Number(roundOff) !== 0 && (
                    <div className="flex justify-between text-[10px] text-gray-700">
                        <span>Round-Off:</span>
                        <span>{Number(roundOff) > 0 ? `+₹${Number(roundOff).toFixed(2)}` : `-₹${Math.abs(Number(roundOff)).toFixed(2)}`}</span>
                    </div>
                )}
                <div className="text-center font-bold text-[10px] my-1">
                    ----------------------------------------
                </div>
                <div className="flex justify-between font-extrabold text-sm border-t border-b border-black py-1">
                    <span>GRAND TOTAL:</span>
                    <span>₹{Number(grandTotal).toFixed(2)}</span>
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
