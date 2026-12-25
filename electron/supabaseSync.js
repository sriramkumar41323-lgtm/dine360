import { createClient } from '@supabase/supabase-js';

const DEFAULT_URL = 'https://gdeqycudvaooypkoiqkj.supabase.co';
const DEFAULT_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImdkZXF5Y3VkdmFvb3lwa29pcWtqIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODgwOTM0MzUsImV4cCI6MjEwMzY2OTQzNX0.foEik180bUqWRtVAALsKukt_gE7HeCdWk1A3DOwV0u4';

const SUPABASE_URL = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || DEFAULT_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || DEFAULT_KEY;

let supabase = null;

export function getSupabaseClient() {
    if (!supabase) {
        supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
    }
    return supabase;
}

export function isCloudConfigured() {
    return Boolean(SUPABASE_URL && SUPABASE_ANON_KEY && SUPABASE_URL !== 'https://xyzcompany.supabase.co');
}

export async function setCloudAuthSession(session) {
    if (!isCloudConfigured()) return false;
    try {
        const client = getSupabaseClient();
        if (!session || !session.access_token || !session.refresh_token) {
            await client.auth.signOut({ scope: 'local' }).catch(() => { });
            return true;
        }
        const { error } = await client.auth.setSession({
            access_token: session.access_token,
            refresh_token: session.refresh_token
        });
        if (error) {
            console.warn('[Supabase] Could not set auth session in main process:', error.message);
            return false;
        }
        return true;
    } catch (err) {
        console.warn('[Supabase] setCloudAuthSession exception:', err.message);
        return false;
    }
}

import crypto from 'crypto';

/**
 * Register restaurant in Supabase cloud
 */
export async function registerRestaurantInCloud(restaurantData) {
    if (!isCloudConfigured()) {
        console.log('[Supabase] Cloud not configured or offline mode. Storing locally.');
        return { success: true, cloudSynced: false };
    }

    try {
        const client = getSupabaseClient();
        const rawPassword = restaurantData.password || restaurantData.password_hash || '123456';
        const passwordHash = restaurantData.password_hash || crypto.createHash('sha256').update(String(rawPassword)).digest('hex');

        const rowPayload = {
            restaurant_id: restaurantData.restaurant_id,
            owner_id: restaurantData.owner_id || null,
            owner_email: restaurantData.owner_email || null,
            name: restaurantData.restaurant_name || restaurantData.name,
            phone: restaurantData.phone,
            owner_name: restaurantData.owner_name,
            branch: restaurantData.branch || 'Main Branch',
            location: restaurantData.location || 'India',
            password_hash: passwordHash,
            plan_status: 'trial',
            plan_validity_days: 7,
            trial_start_date: new Date().toISOString(),
            trial_end_date: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
            plan_expiry_date: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
            hardware_id: restaurantData.hardware_id || null,
            is_active: true
        };

        const { data, error } = await client
            .from('restaurants')
            .upsert(rowPayload)
            .select();

        if (error) {
            // If direct insert is blocked by owner-scoped RLS before email confirmation,
            // fall back to SECURITY DEFINER RPC register_restaurant_cloud.
            const { data: rpcData, error: rpcErr } = await client.rpc('register_restaurant_cloud', {
                p_restaurant_id: rowPayload.restaurant_id,
                p_name: rowPayload.name,
                p_phone: rowPayload.phone,
                p_owner_name: rowPayload.owner_name,
                p_owner_email: rowPayload.owner_email,
                p_owner_id: rowPayload.owner_id,
                p_branch: rowPayload.branch,
                p_location: rowPayload.location,
                p_password_hash: rowPayload.password_hash,
                p_hardware_id: rowPayload.hardware_id
            });
            if (!rpcErr) {
                return { success: true, cloudSynced: true, data: rpcData };
            }
            console.error('[Supabase] Cloud registration error:', error, rpcErr);
            return { success: false, cloudSynced: false, error: rpcErr?.message || error.message };
        }

        return { success: true, cloudSynced: true, data };
    } catch (err) {
        console.error('[Supabase] Cloud registration exception:', err);
        return { success: true, cloudSynced: false, error: err.message };
    }
}

/**
 * Sync Ticket to Supabase Cloud (idempotent upsert + item replacement)
 */
export async function syncTicketToCloud(restaurantId, orderData, ticketId) {
    if (!isCloudConfigured() || !restaurantId || !ticketId) return { ok: false, error: 'Missing restaurant or ticket ID' };

    try {
        const client = getSupabaseClient();
        const safeData = orderData || {};
        const createdAtIso = safeData.created_at
            ? (String(safeData.created_at).includes('T') ? safeData.created_at : new Date(`${String(safeData.created_at).replace(' ', 'T')}Z`).toISOString())
            : new Date().toISOString();

        // 1. Insert/Upsert sales ticket
        const { error: ticketError } = await client
            .from('sales_tickets')
            .upsert({
                restaurant_id: restaurantId,
                ticket_id: ticketId,
                order_type: safeData.orderType || safeData.order_type || 'Dine-In',
                table_number: safeData.tableNumber || safeData.table_number || (safeData.selectedTable ? String(safeData.selectedTable) : null),
                subtotal: Number(safeData.subtotal || 0),
                tax: Number(safeData.tax || 0),
                grand_total: Number(safeData.grandTotal || safeData.grand_total || 0),
                payment_method: safeData.paymentMethod || safeData.payment_method || 'Cash',
                status: safeData.status || 'paid',
                total_paid: Number(safeData.totalPaid !== undefined ? safeData.totalPaid : safeData.total_paid !== undefined ? safeData.total_paid : safeData.grandTotal || safeData.grand_total || 0),
                created_at: createdAtIso
            }, { onConflict: 'restaurant_id,ticket_id' });

        if (ticketError) {
            console.error('[Supabase] Failed to sync ticket:', ticketError.message || ticketError);
            const msg = /row-level security|permission denied|42501|jwt/i.test(ticketError.message || '')
                ? 'Owner email login required for cloud sync.'
                : (ticketError.message || 'Cloud sync failed');
            return { ok: false, error: msg };
        }

        // 2. Replace line items cleanly so retries never duplicate rows
        const items = safeData.cartItems || safeData.items || [];
        if (items.length > 0) {
            await client
                .from('sales_ticket_items')
                .delete()
                .eq('restaurant_id', restaurantId)
                .eq('ticket_id', ticketId);

            const ticketItemsRows = items.map(item => ({
                restaurant_id: restaurantId,
                ticket_id: ticketId,
                item_id: Number(item.item_id || item.id || 1),
                item_name: item.item_name || item.name || 'Item',
                quantity: Number(item.qty || item.quantity || 1),
                price_at_time: Number(item.price || item.price_at_time || 0),
                kot_printed: (item.kot_printed === 1 || item.kot_printed === true) ? 1 : 0
            }));

            const { error: itemErr } = await client.from('sales_ticket_items').insert(ticketItemsRows);
            if (itemErr) {
                console.warn('[Supabase] Failed to insert ticket items:', itemErr.message);
                return { ok: false, error: itemErr.message };
            }
        }
        console.log(`[Supabase] Ticket #${ticketId} synced to cloud successfully.`);
        return { ok: true, error: '' };
    } catch (err) {
        console.warn('[Supabase] Background ticket sync skipped (network/offline):', err.message);
        return { ok: false, error: err.message || 'Network/offline error' };
    }
}

/**
 * Flush queued offline SQLite tickets to Supabase Cloud
 */
export async function syncPendingTicketsQueue(defaultRestaurantId, pendingTickets = []) {
    if (!isCloudConfigured() || !Array.isArray(pendingTickets) || pendingTickets.length === 0) {
        return { syncedIds: [], lastError: '' };
    }
    const syncedIds = [];
    let lastError = '';
    for (const ticket of pendingTickets) {
        const targetResId = ticket.restaurant_id || defaultRestaurantId;
        if (!targetResId) continue;
        const res = await syncTicketToCloud(targetResId, ticket, ticket.ticket_id);
        if (res?.ok) {
            syncedIds.push(ticket.ticket_id);
        } else if (res?.error) {
            lastError = res.error;
        }
    }
    return { syncedIds, lastError };
}

/**
 * Sync Single Inventory / Menu Item to Supabase Cloud
 */
export async function syncInventoryItemToCloud(restaurantId, item) {
    if (!isCloudConfigured() || !restaurantId || !item) return;

    try {
        const client = getSupabaseClient();
        await client.from('inventory').upsert({
            restaurant_id: restaurantId,
            item_id: item.item_id || item.id,
            name: item.name,
            price: Number(item.price || 0),
            category: item.category || 'General',
            type: (item.type && ['veg', 'non-veg', 'beverage', 'other'].includes(item.type.toLowerCase())) ? item.type.toLowerCase() : 'other',
            stock_qty: Number(item.stock_qty || item.stock || 100),
            is_active: item.is_active !== undefined ? Boolean(item.is_active) : true,
            updated_at: new Date().toISOString()
        }, { onConflict: 'restaurant_id,item_id' });
        console.log(`[Supabase] Synced inventory item '${item.name}' for ${restaurantId}`);
    } catch (err) {
        console.warn('[Supabase] Inventory item sync failed:', err.message);
    }
}

/**
 * Bulk Sync All Local Inventory Items to Cloud
 */
export async function syncAllInventoryToCloud(restaurantId, items = []) {
    if (!isCloudConfigured() || !restaurantId || !items.length) return;

    try {
        const client = getSupabaseClient();
        const rows = items.map(item => ({
            restaurant_id: restaurantId,
            item_id: item.item_id || item.id,
            name: item.name,
            price: Number(item.price || 0),
            category: item.category || 'General',
            type: (item.type && ['veg', 'non-veg', 'beverage', 'other'].includes(item.type.toLowerCase())) ? item.type.toLowerCase() : 'other',
            stock_qty: Number(item.stock_qty || item.stock || 100),
            is_active: item.is_active !== undefined ? Boolean(item.is_active) : true,
            updated_at: new Date().toISOString()
        }));

        const { error } = await client.from('inventory').upsert(rows, { onConflict: 'restaurant_id,item_id' });
        if (error) {
            console.error('[Supabase] Bulk inventory sync error:', error);
        } else {
            console.log(`[Supabase] Bulk synced ${rows.length} inventory items for ${restaurantId}`);
        }
    } catch (err) {
        console.warn('[Supabase] Bulk inventory sync failed:', err.message);
    }
}

/**
 * Sync Subscription Payment & Extended Plan Expiry to Supabase Cloud
 */
export async function syncSubscriptionPaymentToCloud(restaurantId, paymentData, result) {
    if (!isCloudConfigured() || !restaurantId) return;

    try {
        const client = getSupabaseClient();
        const safePay = paymentData || {};

        await client.from('subscriptions_payments').upsert({
            restaurant_id: restaurantId,
            plan_name: safePay.plan_name || 'Starter Monthly Plan',
            amount: Number(safePay.amount || 0),
            payment_method: safePay.payment_method || 'UPI',
            transaction_id: safePay.transaction_id || result?.transaction_id || `TXN-${Date.now()}`,
            validity_days: Number(safePay.validity_days || 30),
            status: 'completed'
        }, { onConflict: 'transaction_id' });

        await client.from('restaurants').update({
            plan_status: 'active',
            plan_validity_days: Number(safePay.validity_days || 30),
            plan_expiry_date: result?.plan_expiry_date || new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
            updated_at: new Date().toISOString()
        }).eq('restaurant_id', restaurantId);

        console.log(`[Supabase] Synced subscription payment for ${restaurantId}`);
    } catch (err) {
        console.warn('[Supabase] Subscription payment cloud sync failed:', err.message);
    }
}
