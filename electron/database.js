import sqlite3 from 'sqlite3';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import electron from 'electron';
const app = typeof electron === 'object' && electron ? electron.app : null;
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Ensure data directory exists in OS User Data folder for production
const dataDir = process.env.DINE360_DATA_DIR || (app ? app.getPath('userData') : path.join(__dirname, '../data'));
if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
}

const dbPath = path.join(dataDir, 'dine360.sqlite');
const db = new sqlite3.Database(dbPath, (err) => {
    if (err) {
        console.error('Error opening SQLite database:', err);
    } else {
        console.log('Connected to SQLite database at:', dbPath);
    }
});

const dbRunAsync = (sql, params = []) =>
    new Promise((resolve, reject) => {
        db.run(sql, params, function (err) {
            if (err) reject(err);
            else resolve(this);
        });
    });

const dbGetAsync = (sql, params = []) =>
    new Promise((resolve, reject) => {
        db.get(sql, params, (err, row) => {
            if (err) reject(err);
            else resolve(row);
        });
    });

const dbExecAddColumn = async (sql) => {
    try {
        await dbRunAsync(sql);
    } catch (err) {
        if (!/duplicate column name/i.test(err?.message || '')) {
            throw err;
        }
    }
};

async function runTransactionStep(versionLabel, fn) {
    await dbRunAsync('BEGIN TRANSACTION');
    try {
        await fn();
        await dbRunAsync('COMMIT');
        console.log(`Migration [${versionLabel}] committed successfully.`);
    } catch (err) {
        try {
            await dbRunAsync('ROLLBACK');
        } catch (rbErr) {
            console.warn(`Rollback warning for [${versionLabel}]:`, rbErr?.message || rbErr);
        }
        throw err;
    }
}

let migrationInFlight = false;
let migrationWaiters = [];

async function executeMigrationsSequential() {
    const row = await dbGetAsync('PRAGMA user_version');
    const currentVersion = row ? (row.user_version || 0) : 0;
    console.log(`Current SQLite PRAGMA user_version: ${currentVersion}`);

    // Version 0 -> 1 Migration: Baseline tables & default seed data
    if (currentVersion < 1) {
        console.log('Executing SQLite Schema Migration [Version 0 -> 1]...');
        await runTransactionStep('Version 0 -> 1', async () => {
            await dbRunAsync(`
                CREATE TABLE IF NOT EXISTS inventory (
                    item_id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name TEXT NOT NULL,
                    price REAL NOT NULL,
                    category TEXT NOT NULL,
                    type TEXT NOT NULL
                )
            `);
            await dbRunAsync(`
                CREATE TABLE IF NOT EXISTS tickets (
                    ticket_id INTEGER PRIMARY KEY AUTOINCREMENT,
                    order_type TEXT NOT NULL,
                    table_number TEXT,
                    subtotal REAL NOT NULL,
                    tax REAL NOT NULL,
                    grand_total REAL NOT NULL,
                    payment_method TEXT DEFAULT 'Cash',
                    status TEXT DEFAULT 'paid',
                    total_paid REAL DEFAULT 0,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                )
            `);
            await dbRunAsync(`
                CREATE TABLE IF NOT EXISTS ticket_items (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    ticket_id INTEGER NOT NULL,
                    item_id INTEGER NOT NULL,
                    quantity INTEGER NOT NULL,
                    price_at_time REAL NOT NULL,
                    kot_printed INTEGER DEFAULT 0,
                    FOREIGN KEY (ticket_id) REFERENCES tickets(ticket_id) ON DELETE CASCADE,
                    FOREIGN KEY (item_id) REFERENCES inventory(item_id)
                )
            `);
            await dbRunAsync(`
                CREATE TABLE IF NOT EXISTS users (
                    user_id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name TEXT NOT NULL,
                    pin_hash TEXT NOT NULL,
                    role TEXT CHECK(role IN ('manager', 'cashier')) NOT NULL
                )
            `);
            await dbRunAsync(`
                CREATE TABLE IF NOT EXISTS app_settings (
                    key TEXT PRIMARY KEY,
                    value TEXT
                )
            `);

            const seedRow = await dbGetAsync('SELECT COUNT(*) AS count FROM inventory');
            if (seedRow && seedRow.count === 0) {
                const seedItems = [
                    { id: 1, name: "Paneer Tikka", price: 280, category: "Starters", type: "veg" },
                    { id: 2, name: "Chicken 65", price: 320, category: "Starters", type: "non-veg" },
                    { id: 3, name: "Butter Chicken", price: 450, category: "Main Course", type: "non-veg" },
                    { id: 4, name: "Dal Makhani", price: 290, category: "Main Course", type: "veg" },
                    { id: 5, name: "Hyderabadi Dum Biryani", price: 380, category: "Biryanis", type: "non-veg" },
                    { id: 6, name: "Veg Pulao", price: 250, category: "Biryanis", type: "veg" },
                    { id: 7, name: "Garlic Naan", price: 60, category: "Breads", type: "veg" },
                    { id: 8, name: "Tandoori Roti", price: 40, category: "Breads", type: "veg" },
                    { id: 9, name: "Fresh Lime Soda", price: 90, category: "Beverages", type: "veg" },
                    { id: 10, name: "Mango Lassi", price: 120, category: "Beverages", type: "veg" }
                ];
                for (const item of seedItems) {
                    await dbRunAsync(
                        'INSERT INTO inventory (item_id, name, price, category, type) VALUES (?, ?, ?, ?, ?)',
                        [item.id, item.name, item.price, item.category, item.type]
                    );
                }
                console.log('Seeded default inventory items.');
            }

            // Note: Do NOT seed default PINs (e.g. 1234 / 5678) on fresh installs.
            // First-run setup prompts the owner to create Manager and Cashier PINs.
            await dbRunAsync('PRAGMA user_version = 1');
        });
    }

    // Version 1 -> 2 Migration: Ensure app_settings table exists and update PRAGMA user_version = 2
    if (currentVersion < 2) {
        console.log('Executing SQLite Schema Migration [Version 1 -> 2]...');
        await runTransactionStep('Version 1 -> 2', async () => {
            await dbRunAsync(`
                CREATE TABLE IF NOT EXISTS app_settings (
                    key TEXT PRIMARY KEY,
                    value TEXT
                )
            `);
            await dbRunAsync('PRAGMA user_version = 2');
        });
    }

    // Version 2 -> 3 Migration: Add status, total_paid, and table_number columns to tickets table
    if (currentVersion < 3) {
        console.log('Executing SQLite Schema Migration [Version 2 -> 3]...');
        await runTransactionStep('Version 2 -> 3', async () => {
            await dbExecAddColumn("ALTER TABLE tickets ADD COLUMN status TEXT DEFAULT 'paid'");
            await dbExecAddColumn("ALTER TABLE tickets ADD COLUMN total_paid REAL DEFAULT 0");
            await dbExecAddColumn("ALTER TABLE tickets ADD COLUMN table_number TEXT");
            await dbRunAsync('PRAGMA user_version = 3');
        });
    }

    // Version 3 -> 4 Migration: Add kot_printed column to ticket_items table
    if (currentVersion < 4) {
        console.log('Executing SQLite Schema Migration [Version 3 -> 4]...');
        await runTransactionStep('Version 3 -> 4', async () => {
            await dbExecAddColumn("ALTER TABLE ticket_items ADD COLUMN kot_printed INTEGER DEFAULT 0");
            await dbRunAsync('PRAGMA user_version = 4');
        });
    }

    // Version 4 -> 5 Migration: Add subscriptions_payments table for offline/online payment logging
    if (currentVersion < 5) {
        console.log('Executing SQLite Schema Migration [Version 4 -> 5]...');
        await runTransactionStep('Version 4 -> 5', async () => {
            await dbRunAsync(`
                CREATE TABLE IF NOT EXISTS subscriptions_payments (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    plan_name TEXT NOT NULL,
                    amount REAL NOT NULL,
                    payment_method TEXT DEFAULT 'UPI',
                    transaction_id TEXT,
                    validity_days INTEGER NOT NULL,
                    status TEXT DEFAULT 'completed',
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                )
            `);
            await dbRunAsync('PRAGMA user_version = 5');
        });
    }

    // Version 5 -> 6 Migration: Store item_name & category in ticket_items and captain in tickets
    if (currentVersion < 6) {
        console.log('Executing SQLite Schema Migration [Version 5 -> 6]...');
        await runTransactionStep('Version 5 -> 6', async () => {
            await dbExecAddColumn("ALTER TABLE ticket_items ADD COLUMN item_name TEXT");
            await dbExecAddColumn("ALTER TABLE ticket_items ADD COLUMN category TEXT");
            await dbExecAddColumn("ALTER TABLE tickets ADD COLUMN captain TEXT");
            await dbRunAsync('PRAGMA user_version = 6');
        });
    }

    // Version 6 -> 7 Migration: Support 'captain' role, staff is_active/created_at, and audit_logs table
    if (currentVersion < 7) {
        console.log('Executing SQLite Schema Migration [Version 6 -> 7]...');
        await runTransactionStep('Version 6 -> 7', async () => {
            await dbRunAsync(`
                CREATE TABLE IF NOT EXISTS users_v7 (
                    user_id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name TEXT NOT NULL,
                    pin_hash TEXT NOT NULL,
                    role TEXT CHECK(role IN ('manager', 'cashier', 'captain')) NOT NULL,
                    is_active INTEGER DEFAULT 1,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                )
            `);
            await dbRunAsync(`
                INSERT INTO users_v7 (user_id, name, pin_hash, role, is_active)
                SELECT user_id, name, pin_hash, role, 1 FROM users
            `);
            await dbRunAsync('DROP TABLE IF EXISTS users');
            await dbRunAsync('ALTER TABLE users_v7 RENAME TO users');
            await dbRunAsync(`
                CREATE TABLE IF NOT EXISTS audit_logs (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    restaurant_id TEXT,
                    staff_id INTEGER,
                    staff_name TEXT NOT NULL,
                    staff_role TEXT,
                    action TEXT NOT NULL,
                    details TEXT,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                )
            `);
            await dbRunAsync('CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs(created_at DESC)');
            await dbRunAsync("INSERT OR IGNORE INTO app_settings (key, value) VALUES ('auto_lock_minutes', '5')");
            await dbRunAsync("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('auto_login_enabled', 'false')");
            await dbRunAsync('PRAGMA user_version = 7');
        });
    }

    // Version 7 -> 8 Migration: Persist per-bill tax rates, round-off, discount, service charge & cancel audit columns
    if (currentVersion < 8) {
        console.log('Executing SQLite Schema Migration [Version 7 -> 8]...');
        await runTransactionStep('Version 7 -> 8', async () => {
            await dbExecAddColumn("ALTER TABLE tickets ADD COLUMN cgst_rate REAL DEFAULT 2.5");
            await dbExecAddColumn("ALTER TABLE tickets ADD COLUMN sgst_rate REAL DEFAULT 2.5");
            await dbExecAddColumn("ALTER TABLE tickets ADD COLUMN round_off REAL DEFAULT 0");
            await dbExecAddColumn("ALTER TABLE tickets ADD COLUMN discount REAL DEFAULT 0");
            await dbExecAddColumn("ALTER TABLE tickets ADD COLUMN service_charge REAL DEFAULT 0");
            await dbExecAddColumn("ALTER TABLE tickets ADD COLUMN cancel_reason TEXT");
            await dbExecAddColumn("ALTER TABLE tickets ADD COLUMN cancelled_by TEXT");
            await dbRunAsync('PRAGMA user_version = 8');
        });
    }

    // Version 8 -> 9 Migration: Metadata (restaurant_id, created_by, created_at), stock/availability & background cloud sync tracking
    if (currentVersion < 9) {
        console.log('Executing SQLite Schema Migration [Version 8 -> 9]...');
        await runTransactionStep('Version 8 -> 9', async () => {
            await dbExecAddColumn("ALTER TABLE tickets ADD COLUMN restaurant_id TEXT");
            await dbExecAddColumn("ALTER TABLE tickets ADD COLUMN created_by TEXT");
            await dbExecAddColumn("ALTER TABLE tickets ADD COLUMN cloud_synced INTEGER DEFAULT 0");
            await dbExecAddColumn("ALTER TABLE tickets ADD COLUMN synced_at TEXT");

            await dbExecAddColumn("ALTER TABLE ticket_items ADD COLUMN restaurant_id TEXT");
            await dbExecAddColumn("ALTER TABLE ticket_items ADD COLUMN created_by TEXT");
            await dbExecAddColumn("ALTER TABLE ticket_items ADD COLUMN created_at DATETIME");
            await dbRunAsync("UPDATE ticket_items SET created_at = CURRENT_TIMESTAMP WHERE created_at IS NULL");

            await dbExecAddColumn("ALTER TABLE inventory ADD COLUMN restaurant_id TEXT");
            await dbExecAddColumn("ALTER TABLE inventory ADD COLUMN created_by TEXT");
            await dbExecAddColumn("ALTER TABLE inventory ADD COLUMN stock_qty INTEGER DEFAULT 100");
            await dbExecAddColumn("ALTER TABLE inventory ADD COLUMN is_active INTEGER DEFAULT 1");
            await dbExecAddColumn("ALTER TABLE inventory ADD COLUMN created_at DATETIME");
            await dbExecAddColumn("ALTER TABLE inventory ADD COLUMN updated_at DATETIME");
            await dbRunAsync("UPDATE inventory SET created_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE created_at IS NULL");

            await dbExecAddColumn("ALTER TABLE subscriptions_payments ADD COLUMN restaurant_id TEXT");
            await dbExecAddColumn("ALTER TABLE subscriptions_payments ADD COLUMN created_by TEXT");

            await dbRunAsync('CREATE INDEX IF NOT EXISTS idx_tickets_cloud_synced ON tickets(status, cloud_synced)');
            await dbRunAsync('PRAGMA user_version = 9');
        });
    }

    const finalRow = await dbGetAsync('PRAGMA user_version');
    return finalRow ? finalRow.user_version : currentVersion;
}

export function runMigrations(callback) {
    if (callback) migrationWaiters.push(callback);
    if (migrationInFlight) return;

    migrationInFlight = true;
    executeMigrationsSequential()
        .then((finalVer) => {
            migrationInFlight = false;
            const waiters = migrationWaiters.splice(0);
            waiters.forEach((cb) => cb(null, finalVer));
        })
        .catch((err) => {
            migrationInFlight = false;
            console.error('SQLite migration failed:', err);
            const waiters = migrationWaiters.splice(0);
            waiters.forEach((cb) => cb(err));
        });
}

// Auto-run migration on module load
runMigrations((err, version) => {
    if (err) {
        console.error('Initial database migration encountered error:', err);
    } else {
        console.log(`SQLite database initialized at PRAGMA user_version = ${version}`);
    }
});

export function saveTicket(orderData, callback) {
    const safeData = orderData || {};
    const order_type = safeData.orderType || safeData.order_type || 'Dine-In';
    const table_number = safeData.tableNumber || safeData.table_number || (safeData.selectedTable ? String(safeData.selectedTable) : null);
    const subtotal = Number(safeData.subtotal || 0);
    const tax = Number(safeData.tax || 0);
    const grand_total = Number(safeData.grandTotal || safeData.grand_total || 0);
    const payment_method = safeData.paymentMethod || safeData.payment_method || 'Cash';
    const status = safeData.status || 'paid';
    const captain = safeData.captain || null;
    const created_by = safeData.createdBy || safeData.created_by || captain || 'Staff';
    const cgst_rate = safeData.cgstRate !== undefined ? Number(safeData.cgstRate) : 2.5;
    const sgst_rate = safeData.sgstRate !== undefined ? Number(safeData.sgstRate) : 2.5;
    const round_off = Number(safeData.roundOff || 0);
    const discount = Number(safeData.discount || 0);
    const service_charge = Number(safeData.serviceCharge || 0);
    const total_paid = safeData.totalPaid !== undefined ? Number(safeData.totalPaid) : (safeData.total_paid !== undefined ? Number(safeData.total_paid) : (status === 'open' ? 0 : grand_total));
    const cloud_synced = safeData.cloudSynced ? 1 : 0;
    const items = safeData.cartItems || safeData.items || [];

    const finishWithResId = (resolvedResId) => {
        const resId = safeData.restaurantId || safeData.restaurant_id || resolvedResId || null;

        db.serialize(() => {
            db.run('BEGIN TRANSACTION');

            const insertTicketSql = `
                INSERT INTO tickets (order_type, table_number, subtotal, tax, grand_total, payment_method, status, total_paid, captain, cgst_rate, sgst_rate, round_off, discount, service_charge, restaurant_id, created_by, cloud_synced)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `;

            db.run(insertTicketSql, [order_type, table_number, subtotal, tax, grand_total, payment_method, status, total_paid, captain, cgst_rate, sgst_rate, round_off, discount, service_charge, resId, created_by, cloud_synced], function (err) {
                if (err) {
                    db.run('ROLLBACK');
                    return callback(err);
                }

                const ticketId = this.lastID;

                if (!items || items.length === 0) {
                    db.run('COMMIT');
                    return callback(null, ticketId);
                }

                const insertItemSql = `
                    INSERT INTO ticket_items (ticket_id, item_id, item_name, category, quantity, price_at_time, kot_printed, restaurant_id, created_by, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
                `;

                const stmt = db.prepare(insertItemSql);
                let hasError = false;
                let pendingCount = items.length;

                items.forEach((item) => {
                    const rawId = item.id || item.item_id;
                    const itemId = Number(rawId) || 0;
                    const itemName = item.name || item.item_name || 'Item';
                    const itemCategory = item.category || 'General';
                    const quantity = item.qty || item.quantity || 1;
                    const priceAtTime = item.price || item.price_at_time || 0;
                    const kotPrinted = (item.kot_printed === 1 || item.kot_printed === true || item.kotPrinted === 1) ? 1 : 0;

                    stmt.run([ticketId, itemId, itemName, itemCategory, quantity, priceAtTime, kotPrinted, resId, created_by], (itemErr) => {
                        if (itemErr && !hasError) {
                            hasError = true;
                            db.run('ROLLBACK');
                            return callback(itemErr);
                        }
                        pendingCount--;
                        if (pendingCount === 0 && !hasError) {
                            stmt.finalize();
                            db.run('COMMIT');
                            return callback(null, ticketId);
                        }
                    });
                });
            });
        });
    };

    if (safeData.restaurantId || safeData.restaurant_id) {
        finishWithResId(safeData.restaurantId || safeData.restaurant_id);
    } else {
        getSetting('restaurant_id', (err, val) => finishWithResId(!err ? val : null));
    }
}

function getIstDateString(daysAgo = 0) {
    const targetMs = Date.now() - (daysAgo * 86400000);
    return new Date(targetMs).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

function classifyOrderChannel(orderType, tableNumber) {
    const typeLower = String(orderType || '').toLowerCase();
    const tableStr = String(tableNumber || '').trim();
    if (typeLower === 'dine-in') return 'dine-in';
    if (typeLower === 'website' || /^takeaway\s*-\s*/i.test(tableStr) || /^web-/i.test(tableStr)) {
        return 'website';
    }
    return 'takeaway';
}

function computeTicketBreakdown(tickets = [], startDate = null, endDate = null) {
    const paymentBreakup = { cash: 0, upi: 0, card: 0, other: 0 };
    const taxGroups = {};
    const summary = {
        startDate,
        endDate,
        total_orders: 0,
        total_revenue: 0,
        avg_order_value: 0,
        subtotal: 0,
        discount: 0,
        tax: 0,
        service_charge: 0,
        round_off: 0,
        dine_in_orders: 0,
        dine_in_revenue: 0,
        takeaway_orders: 0,
        takeaway_revenue: 0,
        website_orders: 0,
        website_revenue: 0
    };

    (tickets || []).forEach(t => {
        const grand = Number(t.grand_total || 0);
        const sub = Number(t.subtotal || 0);
        const disc = Number(t.discount || 0);
        const taxAmt = Number(t.tax || 0);
        const svc = Number(t.service_charge || 0);
        const rOff = Number(t.round_off || 0);

        summary.total_orders += 1;
        summary.total_revenue += grand;
        summary.subtotal += sub;
        summary.discount += disc;
        summary.tax += taxAmt;
        summary.service_charge += svc;
        summary.round_off += rOff;

        const channel = classifyOrderChannel(t.order_type, t.table_number);
        if (channel === 'dine-in') {
            summary.dine_in_orders += 1;
            summary.dine_in_revenue += grand;
        } else if (channel === 'website') {
            summary.website_orders += 1;
            summary.website_revenue += grand;
        } else {
            summary.takeaway_orders += 1;
            summary.takeaway_revenue += grand;
        }

        const slabKey = `${Number(t.cgst_rate || 0)}% + ${Number(t.sgst_rate || 0)}%`;
        if (!taxGroups[slabKey]) {
            taxGroups[slabKey] = { slab: slabKey, cgstRate: Number(t.cgst_rate || 0), sgstRate: Number(t.sgst_rate || 0), bills: 0, taxable: 0, tax: 0, total: 0 };
        }
        taxGroups[slabKey].bills += 1;
        taxGroups[slabKey].taxable += Math.max(0, sub - disc);
        taxGroups[slabKey].tax += taxAmt;
        taxGroups[slabKey].total += grand;

        const pm = String(t.payment_method || 'Cash');
        const cashMatch = pm.match(/Cash:\s*₹?([\d.]+)/i);
        const upiMatch = pm.match(/UPI:\s*₹?([\d.]+)/i);
        const cardMatch = pm.match(/Card:\s*₹?([\d.]+)/i);
        const otherMatch = pm.match(/Other:\s*₹?([\d.]+)/i);

        if (cashMatch || upiMatch || cardMatch || otherMatch) {
            if (cashMatch) paymentBreakup.cash += Number(cashMatch[1] || 0);
            if (upiMatch) paymentBreakup.upi += Number(upiMatch[1] || 0);
            if (cardMatch) paymentBreakup.card += Number(cardMatch[1] || 0);
            if (otherMatch) paymentBreakup.other += Number(otherMatch[1] || 0);
        } else if (/upi/i.test(pm)) {
            paymentBreakup.upi += grand;
        } else if (/card/i.test(pm)) {
            paymentBreakup.card += grand;
        } else if (/cash/i.test(pm)) {
            paymentBreakup.cash += grand;
        } else {
            paymentBreakup.other += grand;
        }
    });

    summary.avg_order_value = summary.total_orders > 0 ? summary.total_revenue / summary.total_orders : 0;

    return {
        summary,
        paymentBreakup,
        taxBreakdown: Object.values(taxGroups)
    };
}

const PAID_TICKETS_RANGE_SQL = `
    SELECT 
        t.ticket_id,
        t.order_type,
        t.table_number,
        t.captain,
        t.subtotal,
        t.tax,
        COALESCE(t.cgst_rate, 2.5) AS cgst_rate,
        COALESCE(t.sgst_rate, 2.5) AS sgst_rate,
        COALESCE(t.round_off, 0) AS round_off,
        COALESCE(t.discount, 0) AS discount,
        COALESCE(t.service_charge, 0) AS service_charge,
        t.grand_total,
        t.payment_method,
        t.created_at,
        GROUP_CONCAT(COALESCE(NULLIF(ti.item_name, ''), i.name, 'Item') || ' (x' || ti.quantity || ')', ', ') AS item_summary
    FROM tickets t
    LEFT JOIN ticket_items ti ON t.ticket_id = ti.ticket_id
    LEFT JOIN inventory i ON ti.item_id = i.item_id
    WHERE t.status = 'paid'
      AND LOWER(COALESCE(t.payment_method, '')) NOT LIKE 'merged%'
      AND date(t.created_at, 'localtime') BETWEEN ? AND ?
    GROUP BY t.ticket_id
    ORDER BY t.ticket_id DESC
`;

const ITEM_SALES_RANGE_SQL = `
    SELECT 
        COALESCE(NULLIF(ti.item_name, ''), i.name, 'Item') AS name,
        COALESCE(NULLIF(ti.category, ''), i.category, 'General') AS category,
        SUM(ti.quantity) AS total_qty,
        SUM(ti.quantity * ti.price_at_time) AS total_sales
    FROM ticket_items ti
    JOIN tickets t ON ti.ticket_id = t.ticket_id
    LEFT JOIN inventory i ON ti.item_id = i.item_id
    WHERE t.status = 'paid'
      AND LOWER(COALESCE(t.payment_method, '')) NOT LIKE 'merged%'
      AND date(t.created_at, 'localtime') BETWEEN ? AND ?
    GROUP BY COALESCE(NULLIF(ti.item_name, ''), i.name, CAST(ti.item_id AS TEXT))
    ORDER BY total_qty DESC, total_sales DESC
`;

export function getSalesReport({ startDate, endDate } = {}, callback) {
    const today = getIstDateString(0);
    const sDate = startDate || today;
    const eDate = endDate || sDate;

    db.all(PAID_TICKETS_RANGE_SQL, [sDate, eDate], (err, tickets) => {
        if (err) return callback(err);

        db.all(ITEM_SALES_RANGE_SQL, [sDate, eDate], (err2, itemSales) => {
            if (err2) return callback(err2);

            const { summary, paymentBreakup, taxBreakdown } = computeTicketBreakdown(tickets || [], sDate, eDate);
            callback(null, {
                summary,
                paymentBreakup,
                taxBreakdown,
                itemSales: itemSales || [],
                tickets: tickets || []
            });
        });
    });
}

export function getSubscriptionPayments(callback) {
    db.all(
        'SELECT id, plan_name, amount, payment_method, transaction_id, validity_days, status, created_at FROM subscriptions_payments ORDER BY id DESC LIMIT 50',
        [],
        (err, rows) => {
            if (err) return callback(err);
            callback(null, rows || []);
        }
    );
}

export function getDashboardMetrics(callback) {
    const todayDate = getIstDateString(0);
    const yesterdayDate = getIstDateString(1);

    db.serialize(() => {
        db.all(PAID_TICKETS_RANGE_SQL, [todayDate, todayDate], (err, todayTickets) => {
            if (err) return callback(err);

            db.all(PAID_TICKETS_RANGE_SQL, [yesterdayDate, yesterdayDate], (err2, yesterdayTickets) => {
                if (err2) return callback(err2);

                db.all(`${ITEM_SALES_RANGE_SQL} LIMIT 5`, [todayDate, todayDate], (err3, topItems) => {
                    if (err3) return callback(err3);

                    const categorySql = `
                        SELECT 
                            COALESCE(NULLIF(ti.category, ''), i.category, 'General') AS category,
                            SUM(ti.quantity) AS total_qty,
                            SUM(ti.quantity * ti.price_at_time) AS total_sales
                        FROM ticket_items ti
                        JOIN tickets t ON ti.ticket_id = t.ticket_id
                        LEFT JOIN inventory i ON ti.item_id = i.item_id
                        WHERE t.status = 'paid'
                          AND LOWER(COALESCE(t.payment_method, '')) NOT LIKE 'merged%'
                          AND date(t.created_at, 'localtime') = ?
                        GROUP BY COALESCE(NULLIF(ti.category, ''), i.category, 'General')
                        ORDER BY total_sales DESC
                    `;

                    db.all(categorySql, [todayDate], (err4, categories) => {
                        if (err4) return callback(err4);

                        const openTicketsSql = `
                            SELECT 
                                t.ticket_id,
                                t.order_type,
                                t.table_number,
                                t.grand_total,
                                t.created_at,
                                GROUP_CONCAT(COALESCE(NULLIF(ti.item_name, ''), i.name, 'Item') || ' (x' || ti.quantity || ')', ', ') AS item_summary
                            FROM tickets t
                            LEFT JOIN ticket_items ti ON t.ticket_id = ti.ticket_id
                            LEFT JOIN inventory i ON ti.item_id = i.item_id
                            WHERE t.status = 'open'
                            GROUP BY t.ticket_id
                            ORDER BY t.ticket_id DESC
                        `;

                        db.all(openTicketsSql, [], (err5, openTickets) => {
                            if (err5) return callback(err5);

                            db.get(`SELECT value FROM app_settings WHERE key = 'last_backup_time'`, [], (err6, backupRow) => {
                                if (err6) return callback(err6);

                                const todayData = computeTicketBreakdown(todayTickets || [], todayDate, todayDate);
                                const yesterdayData = computeTicketBreakdown(yesterdayTickets || [], yesterdayDate, yesterdayDate);

                                callback(null, {
                                    summary: {
                                        ...todayData.summary,
                                        today_revenue: todayData.summary.total_revenue,
                                        today_orders: todayData.summary.total_orders,
                                        yesterday_revenue: yesterdayData.summary.total_revenue,
                                        yesterday_orders: yesterdayData.summary.total_orders,
                                        today_date: todayDate,
                                        yesterday_date: yesterdayDate
                                    },
                                    paymentBreakup: todayData.paymentBreakup,
                                    yesterdaySummary: yesterdayData.summary,
                                    topItems: topItems || [],
                                    categories: categories || [],
                                    pendingLocalTickets: openTickets || [],
                                    recentTickets: todayTickets || [],
                                    lastBackupTime: backupRow?.value || null
                                });
                            });
                        });
                    });
                });
            });
        });
    });
}

export function getInventory(callbackOrActiveOnly, maybeCallback) {
    let activeOnly = false;
    let cb = callbackOrActiveOnly;
    if (typeof callbackOrActiveOnly === 'boolean') {
        activeOnly = callbackOrActiveOnly;
        cb = maybeCallback;
    }
    const sql = activeOnly
        ? 'SELECT * FROM inventory WHERE COALESCE(is_active, 1) = 1 ORDER BY item_id ASC'
        : 'SELECT * FROM inventory ORDER BY item_id ASC';
    db.all(sql, [], (err, rows) => {
        if (err) return cb(err);
        cb(null, (rows || []).map(r => ({
            ...r,
            is_active: r.is_active === undefined || r.is_active === null ? true : Boolean(r.is_active),
            stock_qty: r.stock_qty === undefined || r.stock_qty === null ? 100 : Number(r.stock_qty)
        })));
    });
}

export function addInventoryItem(item, callback) {
    const { item_id, id, name, price, category, type, restaurant_id, restaurantId, created_by, createdBy, stock_qty, is_active } = item || {};
    const explicitId = Number(item_id || id);
    const activeInt = is_active === false || is_active === 0 ? 0 : 1;
    const stockVal = stock_qty !== undefined && stock_qty !== null ? Number(stock_qty) : 100;
    const resId = restaurant_id || restaurantId || null;
    const staffName = created_by || createdBy || 'Manager';

    if (explicitId && !isNaN(explicitId)) {
        const sql = `
            INSERT OR REPLACE INTO inventory (item_id, name, price, category, type, restaurant_id, created_by, stock_qty, is_active, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE((SELECT created_at FROM inventory WHERE item_id = ?), CURRENT_TIMESTAMP), CURRENT_TIMESTAMP)
        `;
        db.run(sql, [explicitId, name, Number(price), category, type, resId, staffName, stockVal, activeInt, explicitId], function (err) {
            if (err) return callback(err);
            callback(null, explicitId);
        });
    } else {
        const sql = `
            INSERT INTO inventory (name, price, category, type, restaurant_id, created_by, stock_qty, is_active, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
        `;
        db.run(sql, [name, Number(price), category, type, resId, staffName, stockVal, activeInt], function (err) {
            if (err) return callback(err);
            callback(null, this.lastID);
        });
    }
}

export function updateInventoryItem(item, callback) {
    const { item_id, id, name, price, category, type, stock_qty, is_active, created_by, createdBy } = item || {};
    const targetId = item_id || id;
    const activeInt = is_active === undefined ? null : (is_active ? 1 : 0);
    const stockVal = stock_qty !== undefined && stock_qty !== null ? Number(stock_qty) : null;
    const staffName = created_by || createdBy || null;
    const sql = `
        UPDATE inventory
        SET name=?, price=?, category=?, type=?,
            stock_qty = COALESCE(?, stock_qty),
            is_active = COALESCE(?, is_active),
            created_by = COALESCE(?, created_by),
            updated_at = CURRENT_TIMESTAMP
        WHERE item_id=?
    `;
    db.run(sql, [name, Number(price), category, type, stockVal, activeInt, staffName, targetId], function (err) {
        if (err) return callback(err);
        callback(null, this.changes);
    });
}

export function toggleInventoryActive(itemId, isActive, callback) {
    const numericId = Number(itemId);
    const activeInt = isActive ? 1 : 0;
    if (!numericId || isNaN(numericId)) return callback(null, 0);
    db.run(
        'UPDATE inventory SET is_active = ?, updated_at = CURRENT_TIMESTAMP WHERE item_id = ?',
        [activeInt, numericId],
        function (err) {
            if (err) return callback(err);
            callback(null, this.changes);
        }
    );
}

export function cacheInventoryFromCloud(restaurantId, items = [], callback) {
    if (!Array.isArray(items)) return callback && callback(null, 0);
    db.serialize(() => {
        db.run('BEGIN TRANSACTION');
        const stmt = db.prepare(`
            INSERT OR REPLACE INTO inventory (item_id, name, price, category, type, restaurant_id, stock_qty, is_active, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
        `);
        items.forEach(item => {
            const numId = Number(item.item_id || item.id);
            if (!numId || isNaN(numId)) return;
            stmt.run([
                numId,
                item.name || 'Item',
                Number(item.price || 0),
                item.category || 'General',
                item.type || 'veg',
                restaurantId || item.restaurant_id || null,
                item.stock_qty !== undefined && item.stock_qty !== null ? Number(item.stock_qty) : 100,
                item.is_active === false || item.is_active === 0 ? 0 : 1
            ]);
        });
        stmt.finalize((err) => {
            if (err) {
                db.run('ROLLBACK');
                return callback && callback(err);
            }
            db.run('COMMIT', (cErr) => {
                if (cErr) return callback && callback(cErr);
                callback && callback(null, items.length);
            });
        });
    });
}

export function deleteInventoryItem(itemId, callback) {
    const numericId = Number(itemId);
    if (!numericId || isNaN(numericId)) {
        return callback(null, 0);
    }
    const sql = 'DELETE FROM inventory WHERE item_id=?';
    db.run(sql, [numericId], function (err) {
        if (err) return callback(err);
        callback(null, this.changes);
    });
}

const PIN_REGEX = /^\d{4,6}$/;
const MAX_PIN_ATTEMPTS = 5;
const PIN_LOCK_MS = 30 * 1000;

function hashPinScrypt(pin) {
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync(String(pin), salt, 32).toString('hex');
    return `scrypt$${salt}$${derived}`;
}

function verifyPinAgainstHash(pin, storedHash) {
    const cleanPin = String(pin || '');
    const stored = String(storedHash || '');
    if (!stored) return false;

    if (stored.startsWith('scrypt$')) {
        const parts = stored.split('$');
        if (parts.length !== 3) return false;
        const [, salt, hexHash] = parts;
        const derivedBuf = crypto.scryptSync(cleanPin, salt, 32);
        const storedBuf = Buffer.from(hexHash, 'hex');
        if (derivedBuf.length !== storedBuf.length) return false;
        return crypto.timingSafeEqual(derivedBuf, storedBuf);
    }

    // Legacy SHA-256 fallback for pre-existing local databases until staff changes PIN
    const shaHex = crypto.createHash('sha256').update(cleanPin).digest('hex');
    const a = Buffer.from(shaHex, 'hex');
    const b = Buffer.from(stored, 'hex');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

export function logAuditEvent(eventData, callback) {
    const safe = eventData || {};
    const action = String(safe.action || 'unknown');
    const staffName = String(safe.staff_name || 'System');
    const staffRole = safe.staff_role ? String(safe.staff_role) : null;
    const staffId = safe.staff_id ? Number(safe.staff_id) : null;
    const details = typeof safe.details === 'string' ? safe.details : JSON.stringify(safe.details || {});

    const insertRow = (restId) => {
        db.run(
            `INSERT INTO audit_logs (restaurant_id, staff_id, staff_name, staff_role, action, details) VALUES (?, ?, ?, ?, ?, ?)`,
            [restId || null, staffId, staffName, staffRole, action, details],
            function (err) {
                if (callback) {
                    if (err) return callback(err);
                    callback(null, { success: true, id: this.lastID });
                }
            }
        );
    };

    if (safe.restaurant_id) {
        insertRow(safe.restaurant_id);
    } else {
        getSetting('restaurant_id', (err, rId) => {
            insertRow(err ? null : rId);
        });
    }
}

export function getAuditLogs(limit = 100, callback) {
    const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
    db.all(
        `SELECT id, restaurant_id, staff_id, staff_name, staff_role, action, details, created_at FROM audit_logs ORDER BY id DESC LIMIT ?`,
        [safeLimit],
        (err, rows) => {
            if (err) return callback(err);
            callback(null, rows || []);
        }
    );
}

export function getAuthStatus(callback) {
    db.all('SELECT user_id, role, is_active FROM users', [], (err, rows) => {
        if (err) return callback(err);
        const list = rows || [];
        const activeManagers = list.filter(u => u.role === 'manager' && u.is_active !== 0);
        const activeStaff = list.filter(u => u.is_active !== 0);
        db.all("SELECT key, value FROM app_settings WHERE key IN ('auto_lock_minutes', 'pin_failed_attempts', 'pin_locked_until')", [], (sErr, sRows) => {
            if (sErr) return callback(sErr);
            const settings = {};
            (sRows || []).forEach(r => { settings[r.key] = r.value; });
            const lockedUntil = Number(settings.pin_locked_until || 0);
            const now = Date.now();
            callback(null, {
                hasUsers: list.length > 0 && activeManagers.length > 0,
                userCount: list.length,
                activeStaffCount: activeStaff.length,
                autoLockMinutes: Math.max(1, Number(settings.auto_lock_minutes || 5)),
                failedAttempts: Number(settings.pin_failed_attempts || 0),
                lockedUntil: lockedUntil > now ? lockedUntil : 0
            });
        });
    });
}

export function setupInitialPins(payload, callback) {
    const {
        managerName = 'Owner / Manager',
        managerPin,
        cashierName = 'Cashier',
        cashierPin
    } = payload || {};

    if (!PIN_REGEX.test(String(managerPin || ''))) {
        return callback(null, { success: false, error: 'Manager PIN must be 4 to 6 digits.' });
    }
    if (!PIN_REGEX.test(String(cashierPin || ''))) {
        return callback(null, { success: false, error: 'Cashier PIN must be 4 to 6 digits.' });
    }
    if (String(managerPin) === String(cashierPin)) {
        return callback(null, { success: false, error: 'Manager PIN and Cashier PIN must be different.' });
    }

    db.get('SELECT COUNT(*) AS count FROM users', [], (err, row) => {
        if (err) return callback(err);
        if (row && row.count > 0) {
            return callback(null, { success: false, error: 'Initial PINs are already configured.' });
        }

        const mName = String(managerName || 'Owner / Manager').trim() || 'Owner / Manager';
        const cName = String(cashierName || 'Cashier').trim() || 'Cashier';
        const mHash = hashPinScrypt(managerPin);
        const cHash = hashPinScrypt(cashierPin);

        db.serialize(() => {
            db.run('BEGIN TRANSACTION');
            const stmt = db.prepare('INSERT INTO users (name, pin_hash, role, is_active) VALUES (?, ?, ?, 1)');
            stmt.run(mName, mHash, 'manager');
            stmt.run(cName, cHash, 'cashier');
            stmt.finalize((fErr) => {
                if (fErr) {
                    db.run('ROLLBACK');
                    return callback(fErr);
                }
                db.run("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('auto_login_enabled', 'false')");
                db.run("INSERT OR IGNORE INTO app_settings (key, value) VALUES ('auto_lock_minutes', '5')");
                db.run('COMMIT', (cErr) => {
                    if (cErr) return callback(cErr);
                    logAuditEvent({
                        staff_name: mName,
                        staff_role: 'manager',
                        action: 'initial_pin_setup',
                        details: `Configured initial Manager (${mName}) and Cashier (${cName}) PINs`
                    }, () => {
                        callback(null, { success: true });
                    });
                });
            });
        });
    });
}

export function authenticateUser(pin, callback) {
    const cleanPin = String(pin || '');
    db.all("SELECT key, value FROM app_settings WHERE key IN ('pin_failed_attempts', 'pin_locked_until')", [], (sErr, sRows) => {
        if (sErr) return callback(sErr);
        const settings = {};
        (sRows || []).forEach(r => { settings[r.key] = r.value; });

        const now = Date.now();
        const lockedUntil = Number(settings.pin_locked_until || 0);
        if (lockedUntil > now) {
            const waitSecs = Math.ceil((lockedUntil - now) / 1000);
            return callback(null, {
                success: false,
                lockedUntil,
                message: `Too many wrong PINs. Wait ${waitSecs} seconds.`
            });
        }

        db.all('SELECT user_id, name, pin_hash, role, is_active FROM users WHERE is_active = 1', [], (err, users) => {
            if (err) return callback(err);

            if (!users || users.length === 0) {
                return callback(null, {
                    success: false,
                    needsSetup: true,
                    message: 'No active staff PINs configured. Complete initial setup first.'
                });
            }

            const matched = users.find(u => verifyPinAgainstHash(cleanPin, u.pin_hash));
            if (matched) {
                db.run("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('pin_failed_attempts', '0')");
                db.run("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('pin_locked_until', '0')");
                const safeUser = { user_id: matched.user_id, name: matched.name, role: matched.role };
                logAuditEvent({
                    staff_id: matched.user_id,
                    staff_name: matched.name,
                    staff_role: matched.role,
                    action: 'login',
                    details: `${matched.name} (${matched.role}) unlocked POS via PIN`
                }, () => {
                    callback(null, { success: true, user: safeUser });
                });
                return;
            }

            const prevFails = Number(settings.pin_failed_attempts || 0);
            const nextFails = prevFails + 1;
            if (nextFails >= MAX_PIN_ATTEMPTS) {
                const lockExpiry = now + PIN_LOCK_MS;
                db.run("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('pin_failed_attempts', '0')");
                db.run("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('pin_locked_until', ?)", [String(lockExpiry)]);
                logAuditEvent({
                    staff_name: 'Unknown',
                    staff_role: 'unauthenticated',
                    action: 'pin_lockout',
                    details: '5 consecutive wrong PIN attempts — terminal locked for 30 seconds'
                }, () => {
                    callback(null, {
                        success: false,
                        lockedUntil: lockExpiry,
                        message: 'Too many wrong PINs. Wait 30 seconds.'
                    });
                });
            } else {
                db.run("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('pin_failed_attempts', ?)", [String(nextFails)]);
                callback(null, {
                    success: false,
                    failedAttempts: nextFails,
                    message: `Invalid PIN (${nextFails}/${MAX_PIN_ATTEMPTS} attempts)`
                });
            }
        });
    });
}

export function listStaff(callback) {
    db.all('SELECT user_id, name, role, is_active, created_at FROM users ORDER BY user_id ASC', [], (err, rows) => {
        if (err) return callback(err);
        callback(null, rows || []);
    });
}

export function createStaff(payload, callback) {
    const { name, role, pin, actor } = payload || {};
    const cleanName = String(name || '').trim();
    const cleanRole = String(role || '').toLowerCase();
    const cleanPin = String(pin || '');

    if (!cleanName) return callback(null, { success: false, error: 'Staff name is required.' });
    if (!['manager', 'cashier'].includes(cleanRole)) {
        return callback(null, { success: false, error: 'Role must be manager or cashier.' });
    }
    if (!PIN_REGEX.test(cleanPin)) {
        return callback(null, { success: false, error: 'PIN must be 4 to 6 digits.' });
    }

    db.all('SELECT user_id, pin_hash FROM users WHERE is_active = 1', [], (err, existing) => {
        if (err) return callback(err);
        if ((existing || []).some(u => verifyPinAgainstHash(cleanPin, u.pin_hash))) {
            return callback(null, { success: false, error: 'This PIN is already used by another active staff member.' });
        }

        const hash = hashPinScrypt(cleanPin);
        db.run('INSERT INTO users (name, pin_hash, role, is_active) VALUES (?, ?, ?, 1)', [cleanName, hash, cleanRole], function (insErr) {
            if (insErr) return callback(insErr);
            const newId = this.lastID;
            logAuditEvent({
                staff_id: actor?.user_id,
                staff_name: actor?.name || 'Manager',
                staff_role: actor?.role || 'manager',
                action: 'staff_created',
                details: `Added ${cleanName} (${cleanRole})`
            }, () => {
                callback(null, { success: true, user_id: newId });
            });
        });
    });
}

export function updateStaffPin(payload, callback) {
    const { userId, newPin, actor } = payload || {};
    const cleanPin = String(newPin || '');
    if (!PIN_REGEX.test(cleanPin)) {
        return callback(null, { success: false, error: 'PIN must be 4 to 6 digits.' });
    }

    db.all('SELECT user_id, name, role, pin_hash FROM users WHERE is_active = 1', [], (err, existing) => {
        if (err) return callback(err);
        if ((existing || []).some(u => Number(u.user_id) !== Number(userId) && verifyPinAgainstHash(cleanPin, u.pin_hash))) {
            return callback(null, { success: false, error: 'This PIN is already used by another active staff member.' });
        }

        db.get('SELECT user_id, name, role FROM users WHERE user_id = ?', [userId], (uErr, targetUser) => {
            if (uErr) return callback(uErr);
            if (!targetUser) return callback(null, { success: false, error: 'Staff member not found.' });

            const hash = hashPinScrypt(cleanPin);
            db.run('UPDATE users SET pin_hash = ? WHERE user_id = ?', [hash, userId], function (updErr) {
                if (updErr) return callback(updErr);
                logAuditEvent({
                    staff_id: actor?.user_id,
                    staff_name: actor?.name || 'Manager',
                    staff_role: actor?.role || 'manager',
                    action: 'pin_change',
                    details: `Updated PIN for ${targetUser.name} (${targetUser.role})`
                }, () => {
                    callback(null, { success: true });
                });
            });
        });
    });
}

export function toggleStaffActive(payload, callback) {
    const { userId, isActive, actor } = payload || {};
    const activeInt = isActive ? 1 : 0;

    db.all('SELECT user_id, name, role, is_active FROM users', [], (err, rows) => {
        if (err) return callback(err);
        const target = (rows || []).find(u => Number(u.user_id) === Number(userId));
        if (!target) return callback(null, { success: false, error: 'Staff member not found.' });

        if (!activeInt && target.role === 'manager') {
            const otherActiveManagers = (rows || []).filter(u => u.role === 'manager' && u.is_active === 1 && Number(u.user_id) !== Number(userId));
            if (otherActiveManagers.length === 0) {
                return callback(null, { success: false, error: 'Cannot disable the last active Manager.' });
            }
        }

        db.run('UPDATE users SET is_active = ? WHERE user_id = ?', [activeInt, userId], function (updErr) {
            if (updErr) return callback(updErr);
            logAuditEvent({
                staff_id: actor?.user_id,
                staff_name: actor?.name || 'Manager',
                staff_role: actor?.role || 'manager',
                action: 'staff_status_change',
                details: `${activeInt ? 'Enabled' : 'Disabled'} ${target.name} (${target.role})`
            }, () => {
                callback(null, { success: true });
            });
        });
    });
}

export function verifyManagerPin(pin, callback) {
    const cleanPin = String(pin || '');
    const now = Date.now();

    db.all("SELECT key, value FROM app_settings WHERE key IN ('mgr_pin_failed_attempts', 'mgr_pin_locked_until')", [], (sErr, sRows) => {
        if (sErr) return callback(sErr);
        const settingsMap = {};
        (sRows || []).forEach(r => { settingsMap[r.key] = r.value; });

        const lockedUntil = Number(settingsMap.mgr_pin_locked_until || 0);
        if (lockedUntil > now) {
            const waitSecs = Math.ceil((lockedUntil - now) / 1000);
            return callback(null, {
                success: false,
                lockedUntil,
                error: `Too many wrong Manager PIN attempts. Try again in ${waitSecs} seconds.`
            });
        }

        db.all("SELECT user_id, name, pin_hash, role FROM users WHERE is_active = 1 AND role = 'manager'", [], (err, managers) => {
            if (err) return callback(err);
            const matched = (managers || []).find(m => verifyPinAgainstHash(cleanPin, m.pin_hash));
            if (matched) {
                db.run("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('mgr_pin_failed_attempts', '0')");
                db.run("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('mgr_pin_locked_until', '0')");
                return callback(null, {
                    success: true,
                    manager: { user_id: matched.user_id, name: matched.name, role: matched.role }
                });
            }

            const prevFails = Number(settingsMap.mgr_pin_failed_attempts || 0);
            const nextFails = prevFails + 1;
            if (nextFails >= MAX_PIN_ATTEMPTS) {
                const lockExpiry = now + PIN_LOCK_MS;
                db.run("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('mgr_pin_failed_attempts', '0')");
                db.run("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('mgr_pin_locked_until', ?)", [String(lockExpiry)]);
                return callback(null, {
                    success: false,
                    lockedUntil: lockExpiry,
                    error: 'Too many wrong Manager PINs. Locked for 30 seconds.'
                });
            }

            db.run("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('mgr_pin_failed_attempts', ?)", [String(nextFails)]);
            callback(null, {
                success: false,
                failedAttempts: nextFails,
                error: `Invalid Manager PIN (${nextFails}/${MAX_PIN_ATTEMPTS} attempts).`
            });
        });
    });
}

export function cancelTicket(payload, callback) {
    const { ticketId, reason, managerPin, initiatedBy, tableLabel, amount } = payload || {};
    const cleanReason = String(reason || '').trim();
    if (!cleanReason) {
        return callback(null, { success: false, error: 'Cancellation reason is mandatory.' });
    }

    verifyManagerPin(managerPin, (pinErr, pinRes) => {
        if (pinErr) return callback(pinErr);
        if (!pinRes?.success) {
            return callback(null, { success: false, error: pinRes?.error || 'Manager PIN is required.' });
        }

        const mgr = pinRes.manager;
        const finishAuditAndReturn = () => {
            logAuditEvent({
                staff_id: initiatedBy?.user_id || mgr.user_id,
                staff_name: initiatedBy?.name || mgr.name,
                staff_role: initiatedBy?.role || mgr.role,
                action: 'bill_cancelled',
                details: `Voided ${tableLabel || (ticketId ? `Ticket #${ticketId}` : 'Order')} (₹${Number(amount || 0).toFixed(2)}) | Approved by Manager: ${mgr.name} | Reason: ${cleanReason}`
            }, () => {
                callback(null, { success: true, manager: mgr });
            });
        };

        if (!ticketId) {
            finishAuditAndReturn();
            return;
        }

        db.run(
            `UPDATE tickets SET status = 'cancelled', cancel_reason = ?, cancelled_by = ? WHERE ticket_id = ?`,
            [cleanReason, mgr.name, ticketId],
            function (updErr) {
                if (updErr) return callback(updErr);
                finishAuditAndReturn();
            }
        );
    });
}

export function saveSetting(key, value, callback) {
    db.run('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)', [String(key), String(value)], function (err) {
        if (callback) {
            if (err) return callback(err);
            callback(null, { success: true });
        }
    });
}

export function getSetting(key, callback) {
    const sql = 'SELECT value FROM app_settings WHERE key = ?';
    db.get(sql, [key], (err, row) => {
        if (err) return callback(err);
        callback(null, row ? row.value : null);
    });
}

export function saveActivationData(data, callback) {
    const { restaurant_name, license_key, hardware_id } = data || {};
    db.serialize(() => {
        db.run('BEGIN TRANSACTION');
        const sql = 'INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)';
        const stmt = db.prepare(sql);

        stmt.run('is_registered', 'true');
        stmt.run('restaurant_name', restaurant_name || '');
        stmt.run('license_key', license_key || '');
        if (hardware_id) {
            stmt.run('hardware_id', String(hardware_id));
        }

        stmt.finalize((err) => {
            if (err) {
                db.run('ROLLBACK');
                return callback(err);
            }
            db.run('COMMIT', (commitErr) => {
                if (commitErr) return callback(commitErr);
                callback(null, { success: true });
            });
        });
    });
}

export function holdTicket(orderData, callback) {
    const heldOrderData = {
        ...orderData,
        status: 'open',
        totalPaid: 0,
        total_paid: 0
    };
    return saveTicket(heldOrderData, callback);
}

export function getOpenTickets(callback) {
    const ticketsSql = `
        SELECT 
            t.ticket_id,
            t.order_type,
            t.table_number,
            t.subtotal,
            t.tax,
            t.grand_total,
            t.cgst_rate,
            t.sgst_rate,
            t.round_off,
            t.discount,
            t.service_charge,
            t.payment_method,
            t.status,
            t.total_paid,
            t.created_at
        FROM tickets t
        WHERE t.status = 'open' OR t.status = 'bill_printed'
        ORDER BY t.ticket_id DESC
    `;

    db.all(ticketsSql, [], (err, tickets) => {
        if (err) return callback(err);
        if (!tickets || tickets.length === 0) return callback(null, []);

        const itemsSql = `
            SELECT 
                ti.ticket_id,
                ti.id AS ticket_item_id,
                ti.item_id,
                ti.item_name,
                ti.category AS item_category,
                ti.quantity AS qty,
                ti.quantity,
                ti.price_at_time AS price,
                ti.price_at_time,
                ti.kot_printed,
                i.name,
                i.category,
                i.type
            FROM ticket_items ti
            LEFT JOIN inventory i ON ti.item_id = i.item_id
            WHERE ti.ticket_id IN (${tickets.map(() => '?').join(',')})
        `;

        const ticketIds = tickets.map(t => t.ticket_id);
        db.all(itemsSql, ticketIds, (err2, items) => {
            if (err2) return callback(err2);

            const itemsByTicket = {};
            (items || []).forEach(item => {
                if (!itemsByTicket[item.ticket_id]) {
                    itemsByTicket[item.ticket_id] = [];
                }
                itemsByTicket[item.ticket_id].push({
                    id: item.item_id,
                    item_id: item.item_id,
                    ticket_item_id: item.ticket_item_id,
                    name: item.item_name || item.name || 'Item',
                    price: item.price,
                    qty: item.qty,
                    quantity: item.quantity,
                    category: item.item_category || item.category || 'General',
                    type: item.type,
                    kot_printed: (item.kot_printed === 1 || item.kot_printed === true) ? 1 : 0
                });
            });

            const result = tickets.map(t => ({
                ...t,
                items: itemsByTicket[t.ticket_id] || [],
                cartItems: itemsByTicket[t.ticket_id] || []
            }));

            callback(null, result);
        });
    });
}

export function markKotPrinted(ticketId, callback) {
    if (!ticketId) {
        if (callback) callback(null, { success: true });
        return;
    }
    const sql = `UPDATE ticket_items SET kot_printed = 1 WHERE ticket_id = ?`;
    db.run(sql, [ticketId], function (err) {
        if (err) {
            console.error(`Failed to mark kot_printed = 1 for ticket #${ticketId}:`, err);
            if (callback) callback(err);
        } else {
            console.log(`Marked kot_printed = 1 for ticket #${ticketId}, rows modified:`, this.changes);
            if (callback) callback(null, { success: true, changes: this.changes });
        }
    });
}

export function updateOpenTicket(ticketId, updatedData, callback) {
    const safeData = updatedData || {};
    const subtotal = safeData.subtotal !== undefined ? Number(safeData.subtotal) : null;
    const tax = safeData.tax !== undefined ? Number(safeData.tax) : null;
    const rawGrand = safeData.grandTotal !== undefined ? safeData.grandTotal : safeData.grand_total;
    const grand_total = rawGrand !== undefined ? Number(rawGrand) : null;
    const hasExplicitItems = Array.isArray(safeData.cartItems) || Array.isArray(safeData.items);
    const items = safeData.cartItems || safeData.items || [];
    const tableNumber = safeData.tableNumber || safeData.table_number || null;
    const status = safeData.status || null;
    const cgstRate = safeData.cgstRate !== undefined ? Number(safeData.cgstRate) : null;
    const sgstRate = safeData.sgstRate !== undefined ? Number(safeData.sgstRate) : null;
    const roundOff = safeData.roundOff !== undefined ? Number(safeData.roundOff) : null;
    const discount = safeData.discount !== undefined ? Number(safeData.discount) : null;
    const serviceCharge = safeData.serviceCharge !== undefined ? Number(safeData.serviceCharge) : null;

    db.serialize(() => {
        db.run('BEGIN TRANSACTION');

        const updateSql = `
            UPDATE tickets
            SET subtotal = COALESCE(?, subtotal),
                tax = COALESCE(?, tax),
                grand_total = COALESCE(?, grand_total),
                table_number = COALESCE(?, table_number),
                status = COALESCE(?, status),
                cgst_rate = COALESCE(?, cgst_rate),
                sgst_rate = COALESCE(?, sgst_rate),
                round_off = COALESCE(?, round_off),
                discount = COALESCE(?, discount),
                service_charge = COALESCE(?, service_charge)
            WHERE ticket_id = ? AND (status = 'open' OR status = 'bill_printed')
        `;

        db.run(updateSql, [subtotal, tax, grand_total, tableNumber, status, cgstRate, sgstRate, roundOff, discount, serviceCharge, ticketId], function (err) {
            if (err) {
                db.run('ROLLBACK');
                return callback(err);
            }

            // Preserve existing ticket_items when only updating status / table_number
            if (!hasExplicitItems) {
                db.run('COMMIT');
                return callback(null, { success: true, ticketId });
            }

            db.run('DELETE FROM ticket_items WHERE ticket_id = ?', [ticketId], (delErr) => {
                if (delErr) {
                    db.run('ROLLBACK');
                    return callback(delErr);
                }

                if (!items || items.length === 0) {
                    db.run('COMMIT');
                    return callback(null, { success: true, ticketId });
                }

                const insertItemSql = `
                    INSERT INTO ticket_items (ticket_id, item_id, item_name, category, quantity, price_at_time, kot_printed)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                `;

                const stmt = db.prepare(insertItemSql);
                let hasError = false;
                let pendingCount = items.length;

                items.forEach((item) => {
                    const itemId = Number(item.id || item.item_id) || 0;
                    const itemName = item.name || item.item_name || 'Item';
                    const itemCategory = item.category || 'General';
                    const quantity = item.qty || item.quantity || 1;
                    const priceAtTime = item.price || item.price_at_time || 0;
                    const kotPrinted = (item.kot_printed === 1 || item.kot_printed === true || item.kotPrinted === 1) ? 1 : 0;

                    stmt.run([ticketId, itemId, itemName, itemCategory, quantity, priceAtTime, kotPrinted], (itemErr) => {
                        if (itemErr && !hasError) {
                            hasError = true;
                            db.run('ROLLBACK');
                            return callback(itemErr);
                        }
                        pendingCount--;
                        if (pendingCount === 0 && !hasError) {
                            stmt.finalize();
                            db.run('COMMIT');
                            return callback(null, { success: true, ticketId });
                        }
                    });
                });
            });
        });
    });
}

export function closeTicket(ticketId, paymentArg, callback) {
    let payMethod = 'Cash';
    let cb = callback;
    let totalsPatch = null;

    if (typeof paymentArg === 'function') {
        cb = paymentArg;
    } else if (typeof paymentArg === 'string' && paymentArg.trim().length > 0) {
        payMethod = paymentArg;
    } else if (paymentArg && typeof paymentArg === 'object') {
        payMethod = paymentArg.paymentMethod || 'Cash';
        totalsPatch = paymentArg;
    }

    const nextStatus = totalsPatch?.status || 'paid';
    const sql = totalsPatch
        ? `
            UPDATE tickets
            SET status = COALESCE(?, 'paid'),
                payment_method = ?,
                subtotal = COALESCE(?, subtotal),
                tax = COALESCE(?, tax),
                grand_total = COALESCE(?, grand_total),
                total_paid = COALESCE(?, grand_total),
                cgst_rate = COALESCE(?, cgst_rate),
                sgst_rate = COALESCE(?, sgst_rate),
                round_off = COALESCE(?, round_off),
                discount = COALESCE(?, discount),
                service_charge = COALESCE(?, service_charge),
                created_by = COALESCE(?, created_by),
                cloud_synced = ?
            WHERE ticket_id = ?
        `
        : `
            UPDATE tickets
            SET status = 'paid', payment_method = ?, total_paid = grand_total, cloud_synced = 0
            WHERE ticket_id = ?
        `;

    const params = totalsPatch
        ? [
            nextStatus,
            payMethod,
            totalsPatch.subtotal ?? null,
            totalsPatch.tax ?? null,
            totalsPatch.grandTotal ?? null,
            totalsPatch.totalPaid ?? totalsPatch.grandTotal ?? null,
            totalsPatch.cgstRate ?? null,
            totalsPatch.sgstRate ?? null,
            totalsPatch.roundOff ?? null,
            totalsPatch.discount ?? null,
            totalsPatch.serviceCharge ?? null,
            totalsPatch.createdBy || totalsPatch.created_by || null,
            nextStatus === 'paid' ? 0 : 1,
            ticketId
        ]
        : [payMethod, ticketId];

    db.run(sql, params, function (err) {
        if (cb) {
            if (err) return cb(err);
            cb(null, { success: true, ticketId, changes: this.changes });
        }
    });
}

export function getPendingCloudSyncTickets(callback) {
    const sql = `
        SELECT ticket_id, restaurant_id, order_type, table_number, subtotal, tax, grand_total,
               payment_method, status, total_paid, captain, created_by, created_at
        FROM tickets
        WHERE status = 'paid'
          AND LOWER(COALESCE(payment_method, '')) NOT LIKE 'merged%'
          AND COALESCE(cloud_synced, 0) = 0
        ORDER BY ticket_id ASC
        LIMIT 100
    `;
    db.all(sql, [], (err, tickets) => {
        if (err) return callback(err);
        if (!tickets || tickets.length === 0) return callback(null, []);

        const ids = tickets.map(t => t.ticket_id);
        const itemsSql = `
            SELECT ticket_id, item_id, item_name, category, quantity, price_at_time, kot_printed
            FROM ticket_items
            WHERE ticket_id IN (${ids.map(() => '?').join(',')})
        `;
        db.all(itemsSql, ids, (err2, items) => {
            if (err2) return callback(err2);
            const itemsMap = {};
            (items || []).forEach(it => {
                if (!itemsMap[it.ticket_id]) itemsMap[it.ticket_id] = [];
                itemsMap[it.ticket_id].push(it);
            });
            callback(null, tickets.map(t => ({ ...t, items: itemsMap[t.ticket_id] || [] })));
        });
    });
}

export function markTicketsCloudSynced(ticketIds = [], callback) {
    if (!Array.isArray(ticketIds) || ticketIds.length === 0) {
        return callback && callback(null, { success: true, updated: 0 });
    }
    const nowIso = new Date().toISOString();
    const placeholders = ticketIds.map(() => '?').join(',');
    db.run(
        `UPDATE tickets SET cloud_synced = 1, synced_at = ? WHERE ticket_id IN (${placeholders})`,
        [nowIso, ...ticketIds],
        function (err) {
            if (err) return callback && callback(err);
            saveSetting('last_sync_time', nowIso, () => {
                callback && callback(null, { success: true, updated: this.changes, lastSyncTime: nowIso });
            });
        }
    );
}

export function getCloudSyncStatus(callback) {
    db.get(
        "SELECT COUNT(*) AS pendingCount FROM tickets WHERE status = 'paid' AND COALESCE(cloud_synced, 0) = 0",
        [],
        (err, row) => {
            if (err) return callback(err);
            getSetting('last_sync_time', (sErr, lastSyncTime) => {
                callback(null, {
                    pendingCount: Number(row?.pendingCount || 0),
                    lastSyncTime: !sErr ? lastSyncTime : null
                });
            });
        }
    );
}

/**
 * Save new Restaurant Registration with 7-Day Free Trial and persistent auto-login
 */
export function saveRestaurantRegistration(data, callback) {
    const {
        restaurant_name,
        phone,
        owner_name,
        branch,
        location,
        password,
        hardware_id
    } = data || {};

    const cleanName = (restaurant_name || 'My Restaurant').trim();
    const cleanPhone = (phone || '').trim();
    const cleanOwner = (owner_name || '').trim();
    const cleanBranch = (branch || 'Main Branch').trim();
    const cleanLocation = (location || '').trim();

    // Auto-generate Restaurant ID (e.g. D360-HYD-7492)
    const randomSuffix = Math.floor(1000 + Math.random() * 9000);
    const cityCode = cleanLocation ? cleanLocation.slice(0, 3).toUpperCase().replace(/[^A-Z]/g, 'POS') : 'IND';
    const generatedRestaurantId = data.restaurant_id || `D360-${cityCode}-${randomSuffix}`;

    const passwordHash = password ? crypto.createHash('sha256').update(String(password)).digest('hex') : '';

    const now = new Date();
    const trialDays = 7;
    const expiryDate = new Date(now.getTime() + trialDays * 24 * 60 * 60 * 1000);

    db.serialize(() => {
        db.run('BEGIN TRANSACTION');
        const sql = 'INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)';
        const stmt = db.prepare(sql);

        stmt.run('is_registered', 'true');
        stmt.run('restaurant_id', generatedRestaurantId);
        stmt.run('restaurant_name', cleanName);
        stmt.run('phone', cleanPhone);
        stmt.run('owner_name', cleanOwner);
        stmt.run('branch', cleanBranch);
        stmt.run('location', cleanLocation);
        stmt.run('password_hash', passwordHash);
        stmt.run('plan_status', 'trial');
        stmt.run('trial_start_date', now.toISOString());
        stmt.run('trial_end_date', expiryDate.toISOString());
        stmt.run('plan_validity_days', String(trialDays));
        stmt.run('plan_expiry_date', expiryDate.toISOString());
        stmt.run('auto_login_enabled', 'false');
        stmt.run('restaurant_profile', JSON.stringify({
            restaurantId: generatedRestaurantId,
            restaurantName: cleanName,
            branch: cleanBranch,
            address: cleanLocation,
            phone: cleanPhone,
            openingTime: '11:00',
            closingTime: '23:30',
            weeklyHoliday: 'None',
            currency: '₹',
            billFooter: 'Thank you for dining with us! Please visit again'
        }));

        if (hardware_id) {
            stmt.run('hardware_id', String(hardware_id));
        }

        stmt.finalize((err) => {
            if (err) {
                db.run('ROLLBACK');
                return callback(err);
            }
            db.run('COMMIT', (commitErr) => {
                if (commitErr) return callback(commitErr);
                callback(null, {
                    success: true,
                    restaurant_id: generatedRestaurantId,
                    restaurant_name: cleanName,
                    owner_name: cleanOwner,
                    phone: cleanPhone,
                    branch: cleanBranch,
                    location: cleanLocation,
                    plan_status: 'trial',
                    plan_validity_days: trialDays,
                    plan_expiry_date: expiryDate.toISOString(),
                    days_remaining: trialDays
                });
            });
        });
    });
}

/**
 * Login existing restaurant and configure terminal auto-login
 */
export function loginRestaurant(data, callback) {
    const {
        restaurant_id,
        phone,
        password,
        restaurant_name,
        owner_name,
        branch,
        location,
        hardware_id,
        plan_status,
        plan_expiry_date
    } = data || {};

    const passHash = password ? crypto.createHash('sha256').update(String(password)).digest('hex') : '';

    // Check against local stored settings or cloud-passed payload
    getSetting('password_hash', (err, storedHash) => {
        getSetting('restaurant_id', (errId, storedId) => {
            getSetting('phone', (errPhone, storedPhone) => {
                const isLocalMatch = (storedId && storedId === restaurant_id) || (storedPhone && storedPhone === phone);
                if (isLocalMatch && storedHash && passHash && storedHash !== passHash) {
                    return callback(null, { success: false, error: 'Incorrect password' });
                }

                // Save or refresh session & enable auto-login
                const now = new Date();
                const defaultExpiry = plan_expiry_date || new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();

                db.serialize(() => {
                    db.run('BEGIN TRANSACTION');
                    const sql = 'INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)';
                    const stmt = db.prepare(sql);

                    stmt.run('is_registered', 'true');
                    stmt.run('restaurant_id', restaurant_id || storedId || 'D360-CLIENT');
                    if (restaurant_name) stmt.run('restaurant_name', restaurant_name);
                    if (phone) stmt.run('phone', phone);
                    if (owner_name) stmt.run('owner_name', owner_name);
                    if (branch) stmt.run('branch', branch);
                    if (location) stmt.run('location', location);
                    if (passHash) stmt.run('password_hash', passHash);
                    if (plan_status) stmt.run('plan_status', plan_status);
                    stmt.run('plan_expiry_date', defaultExpiry);
                    stmt.run('auto_login_enabled', 'false');
                    if (!isLocalMatch) {
                        let parsedLoc = {};
                        try {
                            if (typeof location === 'string' && location.trim().startsWith('{')) {
                                parsedLoc = JSON.parse(location);
                            }
                        } catch { }
                        stmt.run('restaurant_profile', JSON.stringify({
                            restaurantId: restaurant_id || storedId || 'D360-CLIENT',
                            restaurantName: restaurant_name || 'Dine360 POS',
                            branch: branch || 'Main Branch',
                            address: parsedLoc.address || (typeof location === 'string' && !location.trim().startsWith('{') ? location : ''),
                            phone: phone || '',
                            gstin: parsedLoc.gstin || '',
                            fssai: parsedLoc.fssai || '',
                            openingTime: parsedLoc.openingTime || '11:00',
                            closingTime: parsedLoc.closingTime || '23:30',
                            weeklyHoliday: parsedLoc.weeklyHoliday || 'None',
                            currency: parsedLoc.currency || '₹',
                            billFooter: parsedLoc.billFooter || 'Thank you for dining with us! Please visit again',
                            logoDataUrl: parsedLoc.logoDataUrl || ''
                        }));
                    }
                    if (hardware_id) stmt.run('hardware_id', String(hardware_id));

                    stmt.finalize((finErr) => {
                        if (finErr) {
                            db.run('ROLLBACK');
                            return callback(finErr);
                        }
                        db.run('COMMIT', (cErr) => {
                            if (cErr) return callback(cErr);
                            callback(null, {
                                success: true,
                                restaurant_id: restaurant_id || storedId,
                                restaurant_name: restaurant_name,
                                auto_login_enabled: false
                            });
                        });
                    });
                });
            });
        });
    });
}

/**
 * Retrieve all app settings and calculate remaining trial/plan validity days
 */
export function getLicenseAndPlanStatus(callback) {
    db.all('SELECT key, value FROM app_settings', [], (err, rows) => {
        if (err) return callback(err);

        const settings = {};
        (rows || []).forEach(r => {
            settings[r.key] = r.value;
        });

        const isRegistered = settings.is_registered === 'true';
        const planExpiry = settings.plan_expiry_date ? new Date(settings.plan_expiry_date) : null;
        const now = new Date();

        let daysRemaining = 0;
        let isExpired = false;

        if (planExpiry) {
            const diffMs = planExpiry.getTime() - now.getTime();
            daysRemaining = Math.max(0, Math.ceil(diffMs / (1000 * 60 * 60 * 24)));
            if (daysRemaining <= 0) {
                isExpired = true;
            }
        } else if (isRegistered) {
            // Default 7 days if no expiry set yet
            daysRemaining = 7;
        }

        const planStatus = isExpired ? 'expired' : (settings.plan_status || 'trial');

        callback(null, {
            isRegistered,
            restaurantId: settings.restaurant_id || '',
            restaurantName: settings.restaurant_name || '',
            ownerName: settings.owner_name || '',
            phone: settings.phone || '',
            branch: settings.branch || 'Main Branch',
            location: settings.location || '',
            planStatus: planStatus,
            planExpiryDate: settings.plan_expiry_date || null,
            daysRemaining: daysRemaining,
            isExpired: isExpired,
            autoLoginEnabled: false,
            autoLockMinutes: Math.max(1, Number(settings.auto_lock_minutes || 5))
        });
    });
}

/**
 * Update Subscription Payment & Extend Plan Validity
 */
export function updateSubscriptionPayment(paymentData, callback) {
    const {
        plan_name = 'Starter Monthly',
        amount = 999,
        payment_method = 'UPI',
        validity_days = 30,
        transaction_id = `TXN-${Date.now()}`
    } = paymentData || {};

    const now = new Date();
    const newExpiry = new Date(now.getTime() + validity_days * 24 * 60 * 60 * 1000);

    db.serialize(() => {
        db.run('BEGIN TRANSACTION');

        // 1. Record payment in subscriptions_payments table
        const insertPaymentSql = `
            INSERT INTO subscriptions_payments (plan_name, amount, payment_method, transaction_id, validity_days, status)
            VALUES (?, ?, ?, ?, ?, 'completed')
        `;
        db.run(insertPaymentSql, [plan_name, amount, payment_method, transaction_id, validity_days], (payErr) => {
            if (payErr) {
                console.warn('Could not insert subscription record:', payErr.message);
            }

            // 2. Update app_settings with active status and new expiry date
            const updateSettingsSql = 'INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)';
            const stmt = db.prepare(updateSettingsSql);

            stmt.run('plan_status', 'active');
            stmt.run('plan_validity_days', String(validity_days));
            stmt.run('plan_expiry_date', newExpiry.toISOString());
            stmt.run('last_payment_date', now.toISOString());
            stmt.run('last_transaction_id', transaction_id);

            stmt.finalize((stmtErr) => {
                if (stmtErr) {
                    db.run('ROLLBACK');
                    return callback(stmtErr);
                }

                db.run('COMMIT', (commitErr) => {
                    if (commitErr) return callback(commitErr);
                    callback(null, {
                        success: true,
                        plan_status: 'active',
                        plan_expiry_date: newExpiry.toISOString(),
                        days_remaining: validity_days,
                        transaction_id: transaction_id
                    });
                });
            });
        });
    });
}

/**
 * Reset Registration State (Clears terminal activation to show Registration screen again)
 */
export function resetRegistration(callback) {
    const sql = `
        DELETE FROM app_settings 
        WHERE key IN (
            'is_registered', 'restaurant_id', 'restaurant_name', 'phone', 'owner_name',
            'branch', 'location', 'password_hash', 'plan_status', 'trial_start_date',
            'trial_end_date', 'plan_expiry_date', 'auto_login_enabled',
            'restaurant_profile', 'tax_settings', 'printer_settings', 'supabase_auth_session', 'last_sync_time'
        )
    `;
    db.run(sql, [], function (err) {
        if (callback) {
            if (err) return callback(err);
            callback(null, { success: true, changes: this.changes });
        }
    });
}

export default db;

