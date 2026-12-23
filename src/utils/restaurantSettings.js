import { supabase } from '../supabaseClient';

const ipcRenderer = typeof window !== 'undefined' && window.require ? window.require('electron').ipcRenderer : null;

export const DEFAULT_PROFILE_SETTINGS = {
    restaurantName: 'Dine360 POS',
    branch: 'Main Branch',
    address: '',
    phone: '',
    gstin: '',
    fssai: '',
    logoDataUrl: '',
    openingTime: '11:00',
    closingTime: '23:30',
    weeklyHoliday: 'None',
    currency: '₹',
    billFooter: 'Thank you for dining with us! Please visit again'
};

export const DEFAULT_PRINTER_SETTINGS = {
    billPrinter: '',
    kotPrinter: '',
    paperSize: '80mm',
    copies: 1,
    autoPrintBill: true,
    autoPrintKot: true,
    cashDrawerEnabled: true
};

function getKey(restaurantId, name) {
    const resId = restaurantId || (typeof localStorage !== 'undefined' && localStorage.getItem('dine360_restaurant_id')) || 'default';
    return `dine360_${name}_${resId}`;
}

export function getProfileSettingsSync(restaurantId) {
    const fallback = {
        ...DEFAULT_PROFILE_SETTINGS,
        restaurantName: (typeof localStorage !== 'undefined' && localStorage.getItem('dine360_restaurant_name')) || DEFAULT_PROFILE_SETTINGS.restaurantName,
        branch: (typeof localStorage !== 'undefined' && localStorage.getItem('dine360_branch')) || DEFAULT_PROFILE_SETTINGS.branch,
        address: (typeof localStorage !== 'undefined' && localStorage.getItem('dine360_location')) || '',
        phone: (typeof localStorage !== 'undefined' && localStorage.getItem('dine360_phone')) || ''
    };
    try {
        const raw = localStorage.getItem(getKey(restaurantId, 'profile_settings'));
        if (raw) {
            return { ...fallback, ...JSON.parse(raw) };
        }
    } catch { }
    return fallback;
}

export async function loadProfileSettings(restaurantId) {
    const localSync = getProfileSettingsSync(restaurantId);
    try {
        let raw = null;
        if (ipcRenderer?.invoke) {
            const res = await ipcRenderer.invoke('get-setting', 'restaurant_profile');
            if (res?.success && res.value) raw = res.value;
        } else if (window.electronAPI?.getSetting) {
            const res = await window.electronAPI.getSetting('restaurant_profile');
            if (res?.success && res.value) raw = res.value;
        }
        if (raw) {
            const parsed = JSON.parse(raw);
            // Ignore stale profile settings saved by a previous restaurant after device logout
            if (!parsed.restaurantId || !restaurantId || parsed.restaurantId === restaurantId) {
                const merged = { ...localSync, ...parsed, restaurantId: restaurantId || parsed.restaurantId };
                localStorage.setItem(getKey(restaurantId, 'profile_settings'), JSON.stringify(merged));
                return merged;
            }
        }
    } catch (err) {
        console.warn('Error loading restaurant profile setting:', err);
    }
    return localSync;
}

export async function saveProfileSettings(restaurantId, nextProfile) {
    const merged = {
        ...DEFAULT_PROFILE_SETTINGS,
        ...nextProfile,
        restaurantId: restaurantId || nextProfile?.restaurantId || '',
        restaurantName: String(nextProfile?.restaurantName || 'Dine360 POS').trim(),
        branch: String(nextProfile?.branch || 'Main Branch').trim(),
        address: String(nextProfile?.address || '').trim(),
        phone: String(nextProfile?.phone || '').trim(),
        gstin: String(nextProfile?.gstin || '').trim().toUpperCase(),
        fssai: String(nextProfile?.fssai || '').trim(),
        openingTime: nextProfile?.openingTime || '11:00',
        closingTime: nextProfile?.closingTime || '23:30',
        weeklyHoliday: nextProfile?.weeklyHoliday || 'None',
        currency: nextProfile?.currency || '₹',
        billFooter: String(nextProfile?.billFooter || DEFAULT_PROFILE_SETTINGS.billFooter).trim()
    };

    try {
        localStorage.setItem(getKey(restaurantId, 'profile_settings'), JSON.stringify(merged));
        localStorage.setItem('dine360_restaurant_name', merged.restaurantName);
        localStorage.setItem('dine360_branch', merged.branch);
        localStorage.setItem('dine360_location', merged.address);
        localStorage.setItem('dine360_phone', merged.phone);
    } catch { }

    const serialized = JSON.stringify(merged);
    if (ipcRenderer?.invoke) {
        await Promise.all([
            ipcRenderer.invoke('save-setting', 'restaurant_profile', serialized),
            ipcRenderer.invoke('save-setting', 'restaurant_name', merged.restaurantName),
            ipcRenderer.invoke('save-setting', 'branch', merged.branch),
            ipcRenderer.invoke('save-setting', 'location', merged.address),
            ipcRenderer.invoke('save-setting', 'phone', merged.phone)
        ]);
    } else if (window.electronAPI?.saveSetting) {
        await Promise.all([
            window.electronAPI.saveSetting('restaurant_profile', serialized),
            window.electronAPI.saveSetting('restaurant_name', merged.restaurantName),
            window.electronAPI.saveSetting('branch', merged.branch),
            window.electronAPI.saveSetting('location', merged.address),
            window.electronAPI.saveSetting('phone', merged.phone)
        ]);
    }

    // Sync to Supabase restaurants table (stores extended metadata inside JSON location so website & QR read it automatically)
    if (restaurantId) {
        try {
            const locationPayload = JSON.stringify({
                address: merged.address,
                gstin: merged.gstin,
                fssai: merged.fssai,
                openingTime: merged.openingTime,
                closingTime: merged.closingTime,
                weeklyHoliday: merged.weeklyHoliday,
                currency: merged.currency,
                billFooter: merged.billFooter,
                logoDataUrl: merged.logoDataUrl && merged.logoDataUrl.length < 40000 ? merged.logoDataUrl : ''
            });
            await supabase
                .from('restaurants')
                .update({
                    name: merged.restaurantName,
                    branch: merged.branch,
                    phone: merged.phone,
                    location: locationPayload,
                    updated_at: new Date().toISOString()
                })
                .eq('restaurant_id', restaurantId);
        } catch (err) {
            console.warn('Supabase profile sync deferred (offline):', err?.message || err);
        }
    }

    return merged;
}

export function getPrinterSettingsSync(restaurantId) {
    try {
        const raw = localStorage.getItem(getKey(restaurantId, 'printer_settings'));
        if (raw) return { ...DEFAULT_PRINTER_SETTINGS, ...JSON.parse(raw) };
    } catch { }
    return { ...DEFAULT_PRINTER_SETTINGS };
}

export async function loadPrinterSettings(restaurantId) {
    try {
        let raw = null;
        if (ipcRenderer?.invoke) {
            const res = await ipcRenderer.invoke('get-setting', 'printer_settings');
            if (res?.success && res.value) raw = res.value;
        } else if (window.electronAPI?.getSetting) {
            const res = await window.electronAPI.getSetting('printer_settings');
            if (res?.success && res.value) raw = res.value;
        }
        if (raw) {
            const merged = { ...DEFAULT_PRINTER_SETTINGS, ...JSON.parse(raw) };
            localStorage.setItem(getKey(restaurantId, 'printer_settings'), JSON.stringify(merged));
            return merged;
        }
    } catch (err) {
        console.warn('Error loading printer settings:', err);
    }
    return getPrinterSettingsSync(restaurantId);
}

export async function savePrinterSettings(restaurantId, nextPrinter) {
    const merged = {
        ...DEFAULT_PRINTER_SETTINGS,
        ...nextPrinter,
        copies: Math.max(1, Math.min(5, Number(nextPrinter?.copies || 1))),
        paperSize: nextPrinter?.paperSize === '58mm' ? '58mm' : '80mm',
        autoPrintBill: Boolean(nextPrinter?.autoPrintBill ?? true),
        autoPrintKot: Boolean(nextPrinter?.autoPrintKot ?? true),
        cashDrawerEnabled: Boolean(nextPrinter?.cashDrawerEnabled ?? true)
    };

    try {
        localStorage.setItem(getKey(restaurantId, 'printer_settings'), JSON.stringify(merged));
    } catch { }

    const serialized = JSON.stringify(merged);
    if (ipcRenderer?.invoke) {
        await ipcRenderer.invoke('save-setting', 'printer_settings', serialized);
    } else if (window.electronAPI?.saveSetting) {
        await window.electronAPI.saveSetting('printer_settings', serialized);
    }

    return merged;
}
