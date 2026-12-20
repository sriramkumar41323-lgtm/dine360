const ipcRenderer = typeof window !== 'undefined' && window.require ? window.require('electron').ipcRenderer : null;

async function sha256Hex(str) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(str)));
    return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

function getResKey(suffix) {
    const resId = localStorage.getItem('dine360_restaurant_id') || 'default';
    return `dine360_${resId}_${suffix}`;
}

function isElectronEnv() {
    return Boolean((ipcRenderer && ipcRenderer.invoke) || window.electronAPI?.authenticatePin);
}

async function callIpc(ipcChannel, apiMethod, ...args) {
    if (ipcRenderer && ipcRenderer.invoke) {
        return await ipcRenderer.invoke(ipcChannel, ...args);
    }
    if (window.electronAPI && typeof window.electronAPI[apiMethod] === 'function') {
        return await window.electronAPI[apiMethod](...args);
    }
    return null;
}

/**
 * Retrieve whether staff PINs are configured, current lockout expiry, and auto-lock timeout.
 */
export async function getAuthStatus() {
    if (isElectronEnv()) {
        const res = await callIpc('get-auth-status', 'getAuthStatus');
        return res || { success: true, hasUsers: false, autoLockMinutes: 5, lockedUntil: 0 };
    }

    // Browser dev fallback (no hardcoded default PINs)
    const users = JSON.parse(localStorage.getItem(getResKey('staff_users')) || '[]');
    const activeManagers = users.filter(u => u.role === 'manager' && u.is_active !== 0);
    const lockedUntil = Number(localStorage.getItem(getResKey('pin_locked_until')) || 0);
    const autoLockMinutes = Math.max(1, Number(localStorage.getItem(getResKey('auto_lock_minutes')) || 5));
    return {
        success: true,
        hasUsers: users.length > 0 && activeManagers.length > 0,
        userCount: users.length,
        autoLockMinutes,
        lockedUntil: lockedUntil > Date.now() ? lockedUntil : 0
    };
}

/**
 * First-run PIN setup: Owner creates Manager PIN first, then Cashier PIN.
 */
export async function setupInitialPins({ managerName, managerPin, cashierName, cashierPin }) {
    if (isElectronEnv()) {
        return await callIpc('setup-initial-pins', 'setupInitialPins', {
            managerName,
            managerPin,
            cashierName,
            cashierPin
        });
    }

    if (!/^\d{4,6}$/.test(String(managerPin || '')) || !/^\d{4,6}$/.test(String(cashierPin || ''))) {
        return { success: false, error: 'Both PINs must be 4 to 6 digits.' };
    }
    if (String(managerPin) === String(cashierPin)) {
        return { success: false, error: 'Manager PIN and Cashier PIN must be different.' };
    }

    const salt1 = crypto.randomUUID().slice(0, 16);
    const salt2 = crypto.randomUUID().slice(0, 16);
    const users = [
        {
            user_id: 1,
            name: (managerName || 'Owner / Manager').trim(),
            role: 'manager',
            salt: salt1,
            pin_hash: await sha256Hex(`${salt1}:${managerPin}`),
            is_active: 1,
            created_at: new Date().toISOString()
        },
        {
            user_id: 2,
            name: (cashierName || 'Cashier').trim(),
            role: 'cashier',
            salt: salt2,
            pin_hash: await sha256Hex(`${salt2}:${cashierPin}`),
            is_active: 1,
            created_at: new Date().toISOString()
        }
    ];
    localStorage.setItem(getResKey('staff_users'), JSON.stringify(users));
    await logAuditEvent({
        staff_name: users[0].name,
        staff_role: 'manager',
        action: 'initial_pin_setup',
        details: `Configured initial Manager (${users[0].name}) and Cashier (${users[1].name}) PINs`
    });
    return { success: true };
}

/**
 * Authenticate a staff PIN against local DB (or dev storage), enforcing 5-fail 30s lockout.
 */
export async function authenticateStaffPin(pin) {
    if (isElectronEnv()) {
        return await callIpc('authenticate-pin', 'authenticatePin', pin);
    }

    const now = Date.now();
    const lockedUntil = Number(localStorage.getItem(getResKey('pin_locked_until')) || 0);
    if (lockedUntil > now) {
        const waitSecs = Math.ceil((lockedUntil - now) / 1000);
        return { success: false, lockedUntil, message: `Too many wrong PINs. Wait ${waitSecs} seconds.` };
    }

    const users = JSON.parse(localStorage.getItem(getResKey('staff_users')) || '[]').filter(u => u.is_active !== 0);
    if (users.length === 0) {
        return { success: false, needsSetup: true, message: 'No active staff PINs configured.' };
    }

    let matched = null;
    for (const u of users) {
        const candidate = await sha256Hex(`${u.salt || ''}:${pin}`);
        if (candidate === u.pin_hash) {
            matched = u;
            break;
        }
    }

    if (matched) {
        localStorage.setItem(getResKey('pin_failed_attempts'), '0');
        localStorage.setItem(getResKey('pin_locked_until'), '0');
        const safeUser = { user_id: matched.user_id, name: matched.name, role: matched.role };
        await logAuditEvent({
            staff_id: matched.user_id,
            staff_name: matched.name,
            staff_role: matched.role,
            action: 'login',
            details: `${matched.name} (${matched.role}) unlocked POS via PIN`
        });
        return { success: true, user: safeUser };
    }

    const fails = Number(localStorage.getItem(getResKey('pin_failed_attempts')) || 0) + 1;
    if (fails >= 5) {
        const lockExpiry = now + 30000;
        localStorage.setItem(getResKey('pin_failed_attempts'), '0');
        localStorage.setItem(getResKey('pin_locked_until'), String(lockExpiry));
        await logAuditEvent({
            staff_name: 'Unknown',
            staff_role: 'unauthenticated',
            action: 'pin_lockout',
            details: '5 consecutive wrong PIN attempts — terminal locked for 30 seconds'
        });
        return { success: false, lockedUntil: lockExpiry, message: 'Too many wrong PINs. Wait 30 seconds.' };
    }

    localStorage.setItem(getResKey('pin_failed_attempts'), String(fails));
    return { success: false, failedAttempts: fails, message: `Invalid PIN (${fails}/5 attempts)` };
}

export async function listStaff() {
    if (isElectronEnv()) {
        const res = await callIpc('list-staff', 'listStaff');
        return res?.staff || [];
    }
    return JSON.parse(localStorage.getItem(getResKey('staff_users')) || '[]').map(({ user_id, name, role, is_active, created_at }) => ({
        user_id, name, role, is_active, created_at
    }));
}

export async function createStaff({ name, role, pin, actor }) {
    if (isElectronEnv()) {
        return await callIpc('create-staff', 'createStaff', { name, role, pin, actor });
    }
    const users = JSON.parse(localStorage.getItem(getResKey('staff_users')) || '[]');
    if (!name?.trim() || !/^\d{4,6}$/.test(String(pin || ''))) {
        return { success: false, error: 'Valid name and 4-6 digit PIN are required.' };
    }
    for (const u of users.filter(x => x.is_active !== 0)) {
        if ((await sha256Hex(`${u.salt || ''}:${pin}`)) === u.pin_hash) {
            return { success: false, error: 'This PIN is already used by another active staff member.' };
        }
    }
    const salt = crypto.randomUUID().slice(0, 16);
    const nextId = users.reduce((m, u) => Math.max(m, Number(u.user_id) || 0), 0) + 1;
    users.push({
        user_id: nextId,
        name: name.trim(),
        role,
        salt,
        pin_hash: await sha256Hex(`${salt}:${pin}`),
        is_active: 1,
        created_at: new Date().toISOString()
    });
    localStorage.setItem(getResKey('staff_users'), JSON.stringify(users));
    await logAuditEvent({
        staff_id: actor?.user_id,
        staff_name: actor?.name || 'Manager',
        staff_role: actor?.role || 'manager',
        action: 'staff_created',
        details: `Added ${name.trim()} (${role})`
    });
    return { success: true, user_id: nextId };
}

export async function updateStaffPin({ userId, newPin, actor }) {
    if (isElectronEnv()) {
        return await callIpc('update-staff-pin', 'updateStaffPin', { userId, newPin, actor });
    }
    if (!/^\d{4,6}$/.test(String(newPin || ''))) {
        return { success: false, error: 'PIN must be 4 to 6 digits.' };
    }
    const users = JSON.parse(localStorage.getItem(getResKey('staff_users')) || '[]');
    for (const u of users.filter(x => x.is_active !== 0 && Number(x.user_id) !== Number(userId))) {
        if ((await sha256Hex(`${u.salt || ''}:${newPin}`)) === u.pin_hash) {
            return { success: false, error: 'This PIN is already used by another active staff member.' };
        }
    }
    const target = users.find(u => Number(u.user_id) === Number(userId));
    if (!target) return { success: false, error: 'Staff member not found.' };
    const salt = crypto.randomUUID().slice(0, 16);
    target.salt = salt;
    target.pin_hash = await sha256Hex(`${salt}:${newPin}`);
    localStorage.setItem(getResKey('staff_users'), JSON.stringify(users));
    await logAuditEvent({
        staff_id: actor?.user_id,
        staff_name: actor?.name || 'Manager',
        staff_role: actor?.role || 'manager',
        action: 'pin_change',
        details: `Updated PIN for ${target.name} (${target.role})`
    });
    return { success: true };
}

export async function toggleStaffActive({ userId, isActive, actor }) {
    if (isElectronEnv()) {
        return await callIpc('toggle-staff-active', 'toggleStaffActive', { userId, isActive, actor });
    }
    const users = JSON.parse(localStorage.getItem(getResKey('staff_users')) || '[]');
    const target = users.find(u => Number(u.user_id) === Number(userId));
    if (!target) return { success: false, error: 'Staff member not found.' };
    if (!isActive && target.role === 'manager' && users.filter(u => u.role === 'manager' && u.is_active !== 0 && Number(u.user_id) !== Number(userId)).length === 0) {
        return { success: false, error: 'Cannot disable the last active Manager.' };
    }
    target.is_active = isActive ? 1 : 0;
    localStorage.setItem(getResKey('staff_users'), JSON.stringify(users));
    await logAuditEvent({
        staff_id: actor?.user_id,
        staff_name: actor?.name || 'Manager',
        staff_role: actor?.role || 'manager',
        action: 'staff_status_change',
        details: `${isActive ? 'Enabled' : 'Disabled'} ${target.name} (${target.role})`
    });
    return { success: true };
}

export async function logAuditEvent(eventData) {
    try {
        if (isElectronEnv()) {
            return await callIpc('log-audit-event', 'logAuditEvent', eventData);
        }
        const logs = JSON.parse(localStorage.getItem(getResKey('audit_logs')) || '[]');
        logs.unshift({
            id: Date.now(),
            restaurant_id: localStorage.getItem('dine360_restaurant_id') || null,
            staff_id: eventData?.staff_id || null,
            staff_name: eventData?.staff_name || 'System',
            staff_role: eventData?.staff_role || null,
            action: eventData?.action || 'unknown',
            details: typeof eventData?.details === 'string' ? eventData.details : JSON.stringify(eventData?.details || {}),
            created_at: new Date().toISOString()
        });
        localStorage.setItem(getResKey('audit_logs'), JSON.stringify(logs.slice(0, 200)));
        return { success: true };
    } catch {
        return { success: false };
    }
}

export async function getAuditLogs(limit = 100) {
    if (isElectronEnv()) {
        const res = await callIpc('get-audit-logs', 'getAuditLogs', limit);
        return res?.logs || [];
    }
    return JSON.parse(localStorage.getItem(getResKey('audit_logs')) || '[]').slice(0, limit);
}

export async function setAutoLockMinutes(minutes) {
    const cleanMins = Math.max(1, Math.min(60, Number(minutes) || 5));
    if (isElectronEnv()) {
        return await callIpc('save-setting', 'saveSetting', 'auto_lock_minutes', String(cleanMins));
    }
    localStorage.setItem(getResKey('auto_lock_minutes'), String(cleanMins));
    return { success: true };
}

export async function verifyManagerApproval(pin) {
    if (isElectronEnv()) {
        return await callIpc('verify-manager-pin', 'verifyManagerPin', pin);
    }
    const users = JSON.parse(localStorage.getItem(getResKey('staff_users')) || '[]').filter(u => u.is_active !== 0 && u.role === 'manager');
    for (const u of users) {
        if ((await sha256Hex(`${u.salt || ''}:${pin}`)) === u.pin_hash) {
            return { success: true, manager: { user_id: u.user_id, name: u.name, role: u.role } };
        }
    }
    return { success: false, error: 'Invalid Manager PIN.' };
}

export async function cancelOrderWithApproval({ ticketId, reason, managerPin, initiatedBy, tableLabel, amount }) {
    if (isElectronEnv()) {
        return await callIpc('cancel-ticket', 'cancelTicket', {
            ticketId,
            reason,
            managerPin,
            initiatedBy,
            tableLabel,
            amount
        });
    }
    const cleanReason = String(reason || '').trim();
    if (!cleanReason) return { success: false, error: 'Cancellation reason is mandatory.' };
    const authRes = await verifyManagerApproval(managerPin);
    if (!authRes?.success) return authRes;

    await logAuditEvent({
        staff_id: initiatedBy?.user_id || authRes.manager.user_id,
        staff_name: initiatedBy?.name || authRes.manager.name,
        staff_role: initiatedBy?.role || authRes.manager.role,
        action: 'bill_cancelled',
        details: `Voided ${tableLabel || (ticketId ? `Ticket #${ticketId}` : 'Order')} (₹${Number(amount || 0).toFixed(2)}) | Approved by Manager: ${authRes.manager.name} | Reason: ${cleanReason}`
    });
    return { success: true, manager: authRes.manager };
}
