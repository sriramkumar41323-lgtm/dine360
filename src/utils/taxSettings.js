const ipcRenderer = typeof window !== 'undefined' && window.require ? window.require('electron').ipcRenderer : null;

export const DEFAULT_TAX_SETTINGS = {
    gstEnabled: true,
    cgstRate: 2.5,
    sgstRate: 2.5,
    taxInclusive: false,
    roundOffEnabled: true,
    serviceChargeRate: 0
};

function getStorageKey(restaurantId) {
    const resId = restaurantId || (typeof localStorage !== 'undefined' && localStorage.getItem('dine360_restaurant_id')) || 'default';
    return `dine360_tax_settings_${resId}`;
}

export function getTaxSettingsSync(restaurantId) {
    try {
        const raw = localStorage.getItem(getStorageKey(restaurantId));
        if (raw) {
            const parsed = JSON.parse(raw);
            return { ...DEFAULT_TAX_SETTINGS, ...parsed };
        }
    } catch { }
    return { ...DEFAULT_TAX_SETTINGS };
}

export async function loadTaxSettings(restaurantId) {
    try {
        let raw = null;
        if (ipcRenderer && ipcRenderer.invoke) {
            const res = await ipcRenderer.invoke('get-setting', 'tax_settings');
            if (res?.success && res.value) raw = res.value;
        } else if (window.electronAPI?.getSetting) {
            const res = await window.electronAPI.getSetting('tax_settings');
            if (res?.success && res.value) raw = res.value;
        }
        if (raw) {
            const parsed = JSON.parse(raw);
            const merged = { ...DEFAULT_TAX_SETTINGS, ...parsed };
            localStorage.setItem(getStorageKey(restaurantId), JSON.stringify(merged));
            return merged;
        }
    } catch (err) {
        console.warn('Error loading tax settings:', err);
    }
    return getTaxSettingsSync(restaurantId);
}

export async function saveTaxSettings(restaurantId, nextSettings) {
    const merged = {
        ...DEFAULT_TAX_SETTINGS,
        ...nextSettings,
        gstEnabled: Boolean(nextSettings?.gstEnabled),
        cgstRate: Math.max(0, Number(nextSettings?.cgstRate ?? 2.5)),
        sgstRate: Math.max(0, Number(nextSettings?.sgstRate ?? 2.5)),
        taxInclusive: Boolean(nextSettings?.taxInclusive),
        roundOffEnabled: Boolean(nextSettings?.roundOffEnabled),
        serviceChargeRate: Math.max(0, Number(nextSettings?.serviceChargeRate ?? 0))
    };

    try {
        localStorage.setItem(getStorageKey(restaurantId), JSON.stringify(merged));
    } catch { }

    const serialized = JSON.stringify(merged);
    if (ipcRenderer && ipcRenderer.invoke) {
        await ipcRenderer.invoke('save-setting', 'tax_settings', serialized);
    } else if (window.electronAPI?.saveSetting) {
        await window.electronAPI.saveSetting('tax_settings', serialized);
    }

    return merged;
}

/**
 * Compute bill breakdown from cart items using dynamic tax settings & optional discount.
 */
export function calculateBillTotals(items = [], settingsInput = null, discountAmountInput = 0) {
    const settings = { ...DEFAULT_TAX_SETTINGS, ...(settingsInput || getTaxSettingsSync()) };
    const rawItemsSubtotal = (items || []).reduce((sum, i) => {
        const price = Number(i.price ?? i.price_at_time ?? 0);
        const qty = Number(i.qty ?? i.quantity ?? 1);
        return sum + (price * qty);
    }, 0);

    const discountAmount = Math.min(rawItemsSubtotal, Math.max(0, Number(discountAmountInput) || 0));
    const afterDiscount = Math.max(0, rawItemsSubtotal - discountAmount);

    const cgstRate = settings.gstEnabled ? Math.max(0, Number(settings.cgstRate) || 0) : 0;
    const sgstRate = settings.gstEnabled ? Math.max(0, Number(settings.sgstRate) || 0) : 0;
    const totalGstRate = cgstRate + sgstRate;
    const serviceChargeRate = Math.max(0, Number(settings.serviceChargeRate) || 0);

    let taxableSubtotal = afterDiscount;
    let cgst = 0;
    let sgst = 0;
    let serviceCharge = 0;
    let rawTotal = afterDiscount;

    if (settings.gstEnabled && totalGstRate > 0) {
        if (settings.taxInclusive) {
            taxableSubtotal = afterDiscount / (1 + totalGstRate / 100);
            const totalTax = afterDiscount - taxableSubtotal;
            cgst = totalTax * (cgstRate / totalGstRate);
            sgst = totalTax * (sgstRate / totalGstRate);
            serviceCharge = taxableSubtotal * (serviceChargeRate / 100);
            rawTotal = afterDiscount + serviceCharge;
        } else {
            cgst = afterDiscount * (cgstRate / 100);
            sgst = afterDiscount * (sgstRate / 100);
            serviceCharge = afterDiscount * (serviceChargeRate / 100);
            rawTotal = afterDiscount + cgst + sgst + serviceCharge;
        }
    } else {
        serviceCharge = afterDiscount * (serviceChargeRate / 100);
        rawTotal = afterDiscount + serviceCharge;
    }

    const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
    const roundedSubtotal = round2(rawItemsSubtotal);
    const roundedTaxable = round2(taxableSubtotal);
    const roundedCgst = round2(cgst);
    const roundedSgst = round2(sgst);
    const roundedService = round2(serviceCharge);
    const roundedRawTotal = settings.taxInclusive
        ? round2(afterDiscount + roundedService)
        : round2(afterDiscount + roundedCgst + roundedSgst + roundedService);

    const grandTotal = settings.roundOffEnabled
        ? Math.round(roundedRawTotal)
        : roundedRawTotal;
    const roundOff = round2(grandTotal - roundedRawTotal);

    return {
        subtotal: roundedSubtotal,
        taxableAmount: roundedTaxable,
        discountAmount: round2(discountAmount),
        cgstRate,
        sgstRate,
        taxInclusive: Boolean(settings.taxInclusive),
        cgst: roundedCgst,
        sgst: roundedSgst,
        taxTotal: round2(roundedCgst + roundedSgst),
        serviceChargeRate,
        serviceCharge: roundedService,
        rawTotal: roundedRawTotal,
        roundOffEnabled: Boolean(settings.roundOffEnabled),
        roundOff,
        grandTotal
    };
}
