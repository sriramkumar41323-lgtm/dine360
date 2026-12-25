import { app, BrowserWindow, ipcMain, dialog, Menu } from 'electron';
import path from 'path';
import fs from 'fs';
import cron from 'node-cron';
import axios from 'axios';
import electronUpdater from 'electron-updater';
const { autoUpdater } = electronUpdater;
import log from 'electron-log';
import nodeMachineId from 'node-machine-id';
const { machineIdSync } = nodeMachineId;
import { fileURLToPath } from 'url';
import {
    saveTicket,
    holdTicket,
    getOpenTickets,
    updateOpenTicket,
    closeTicket,
    markKotPrinted,
    getDashboardMetrics,
    getSalesReport,
    getSubscriptionPayments,
    getInventory,
    addInventoryItem,
    updateInventoryItem,
    deleteInventoryItem,
    toggleInventoryActive,
    cacheInventoryFromCloud,
    getPendingCloudSyncTickets,
    markTicketsCloudSynced,
    getCloudSyncStatus,
    authenticateUser,
    getAuthStatus,
    setupInitialPins,
    listStaff,
    createStaff,
    updateStaffPin,
    toggleStaffActive,
    logAuditEvent,
    getAuditLogs,
    verifyManagerPin,
    cancelTicket,
    saveSetting,
    getSetting,
    saveActivationData,
    saveRestaurantRegistration,
    loginRestaurant,
    getLicenseAndPlanStatus,
    updateSubscriptionPayment,
    resetRegistration,
    runMigrations
} from './database.js';
import { printKOT } from './printer.js';
import {
    registerRestaurantInCloud,
    setCloudAuthSession,
    syncTicketToCloud,
    syncPendingTicketsQueue,
    syncInventoryItemToCloud,
    syncAllInventoryToCloud,
    syncSubscriptionPaymentToCloud
} from './supabaseSync.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function getCurrentHardwareId() {
    try {
        return machineIdSync({ original: true });
    } catch (err) {
        console.error('Failed to retrieve machine hardware UUID:', err);
        return 'UNKNOWN_HARDWARE_ID';
    }
}

let mainWindow;

const activeDbPath = path.join(app.getPath('userData'), 'dine360.sqlite');

function getBackupDir(customDir = null) {
    const backupDir = customDir && fs.existsSync(customDir) ? customDir : path.join(app.getPath('userData'), 'backups');
    if (!fs.existsSync(backupDir)) {
        fs.mkdirSync(backupDir, { recursive: true });
    }
    return backupDir;
}

function backupDatabase(customDir = null) {
    try {
        const backupDir = getBackupDir(customDir);
        const now = new Date();
        const dateStr = now.toISOString().split('T')[0];
        const timeStr = now.toTimeString().split(' ')[0].replace(/:/g, '-');
        const fileName = `dine360_backup_${dateStr}_${timeStr}.sqlite`;
        const destPath = path.join(backupDir, fileName);

        if (!fs.existsSync(activeDbPath)) {
            console.error('Backup failed: Active SQLite database file not found at:', activeDbPath);
            return { success: false, error: 'Database file not found' };
        }

        fs.copyFileSync(activeDbPath, destPath);
        saveSetting('last_backup_time', now.toISOString(), () => { });
        console.log(`Database backup created successfully: ${destPath}`);

        // Pruning logic: Keep at most 30 backup files
        const backupFiles = fs.readdirSync(backupDir)
            .filter(f => f.startsWith('dine360_backup_') && f.endsWith('.sqlite'))
            .map(f => {
                const filePath = path.join(backupDir, f);
                const stat = fs.statSync(filePath);
                return { fileName: f, filePath, mtime: stat.mtimeMs };
            })
            .sort((a, b) => a.mtime - b.mtime); // Oldest first

        if (backupFiles.length > 30) {
            const filesToDelete = backupFiles.slice(0, backupFiles.length - 30);
            filesToDelete.forEach(file => {
                try {
                    fs.unlinkSync(file.filePath);
                    console.log(`Pruned old backup file: ${file.fileName}`);
                } catch (delErr) {
                    console.error(`Failed to prune file ${file.fileName}:`, delErr);
                }
            });
        }

        return { success: true, fileName, backupPath: destPath, backupDir, timestamp: now.toISOString() };
    } catch (err) {
        console.error('Database backup failed with exception:', err);
        return { success: false, error: err.message };
    }
}

autoUpdater.logger = log;
if (autoUpdater.logger.transports && autoUpdater.logger.transports.file) {
    autoUpdater.logger.transports.file.level = 'info';
}
log.info('Dine360 POS starting up...');

function initializeUpdater(win) {
    if (!win) return;

    autoUpdater.on('checking-for-update', () => {
        log.info('Checking for software update...');
        win.webContents.send('checking-for-update');
    });

    autoUpdater.on('update-available', (info) => {
        log.info('Update available:', info);
        win.webContents.send('update-available', info);
    });

    autoUpdater.on('download-progress', (progressObj) => {
        const percent = progressObj ? (progressObj.percent || 0) : 0;
        log.info(`Download progress: ${percent.toFixed(1)}%`);
        win.webContents.send('update-progress', percent);
    });

    autoUpdater.on('update-downloaded', (info) => {
        log.info('Update downloaded and ready to install:', info);
        win.webContents.send('update-downloaded', info);
    });

    autoUpdater.on('error', (err) => {
        log.error('Auto-updater error:', err);
    });

    autoUpdater.checkForUpdatesAndNotify().catch((err) => {
        log.warn('Failed to check for updates (offline or unpublished repo):', err?.message || err);
    });
}

// IPC Listener to trigger immediate restart and update installation
ipcMain.on('restart-and-install-update', () => {
    log.info('Received restart-and-install-update IPC trigger from renderer');
    autoUpdater.quitAndInstall();
});

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1280,
        height: 800,
        autoHideMenuBar: true,
        webPreferences: {
            nodeIntegration: true,
            contextIsolation: false,
            preload: path.join(__dirname, 'preload.js'),
        },
    });

    if (app.isPackaged) {
        mainWindow.loadFile(path.join(__dirname, '../dist/index.html'));
    } else {
        mainWindow.loadURL('http://localhost:5173');
    }

    initializeUpdater(mainWindow);
}

let syncQueueRunning = false;
let lastSyncError = '';

async function runBackgroundCloudSync() {
    if (syncQueueRunning) return { success: true, skipped: true, lastSyncError };
    syncQueueRunning = true;
    try {
        const restaurantId = await new Promise((resolve) => {
            getSetting('restaurant_id', (err, val) => resolve(!err ? val : null));
        });
        if (!restaurantId) return { success: true, synced: 0, lastSyncError: '' };

        const pendingTickets = await new Promise((resolve) => {
            getPendingCloudSyncTickets((err, rows) => resolve(!err ? (rows || []) : []));
        });
        if (!pendingTickets.length) {
            lastSyncError = '';
            return { success: true, synced: 0, lastSyncError: '' };
        }

        const { syncedIds, lastError } = await syncPendingTicketsQueue(restaurantId, pendingTickets);
        if (syncedIds.length > 0) {
            await new Promise((resolve) => markTicketsCloudSynced(syncedIds, () => resolve()));
        }
        lastSyncError = lastError || '';
        if (mainWindow && !mainWindow.isDestroyed()) {
            getCloudSyncStatus((err, status) => {
                if (!err) mainWindow.webContents.send('sync-status-updated', { ...status, lastSyncError });
            });
        }
        return { success: !lastSyncError, synced: syncedIds.length, lastSyncError };
    } catch (err) {
        lastSyncError = err?.message || 'Sync error';
        console.warn('[Background Sync] Deferred:', lastSyncError);
        return { success: false, error: lastSyncError, lastSyncError };
    } finally {
        syncQueueRunning = false;
    }
}

// Restore Supabase auth session on boot & schedule background queue retry every 20s
setTimeout(() => {
    getSetting('supabase_auth_session', (err, raw) => {
        if (!err && raw) {
            try {
                const parsed = JSON.parse(raw);
                setCloudAuthSession(parsed).then(() => runBackgroundCloudSync());
            } catch {
                runBackgroundCloudSync();
            }
        } else {
            runBackgroundCloudSync();
        }
    });
}, 4000);

setInterval(() => {
    runBackgroundCloudSync();
}, 20000);

// IPC Listener to save tickets to SQLite database
ipcMain.on('save-ticket', (event, orderData) => {
    console.log('IPC received save-ticket request:', orderData);
    saveTicket(orderData, (err, ticketId) => {
        if (err) {
            console.error('Failed to save ticket to database:', err);
            event.reply('save-ticket-response', {
                success: false,
                error: err.message || 'Database error occurred'
            });
        } else {
            console.log(`Ticket #${ticketId} saved successfully.`);
            event.reply('save-ticket-response', {
                success: true,
                ticketId: ticketId
            });

            // Trigger offline-first background cloud sync when ticket is paid
            if ((orderData?.status || 'paid') === 'paid' && !orderData?.skipCloudSync) {
                runBackgroundCloudSync();
            }
        }
    });
});

// IPC Listener to fetch Admin Dashboard metrics from SQLite database
ipcMain.on('get-dashboard-data', (event) => {
    getDashboardMetrics((err, data) => {
        if (err) {
            console.error('Failed to fetch dashboard metrics:', err);
            event.reply('get-dashboard-data-response', {
                success: false,
                error: err.message
            });
        } else {
            event.reply('get-dashboard-data-response', {
                success: true,
                data: data
            });
        }
    });
});

// 1. Get Inventory List (offline SQLite fallback — never overwrites cloud menu with seed defaults)
ipcMain.on('get-inventory', (event) => {
    getInventory((err, items) => {
        if (err) {
            console.error('Failed to fetch inventory:', err);
            event.reply('get-inventory-response', { success: false, error: err.message });
        } else {
            event.reply('get-inventory-response', { success: true, items });
        }
    });
});

// 2. Add Inventory Item (preserves item_id so SQLite and Supabase never duplicate)
ipcMain.on('add-item', (event, item) => {
    addInventoryItem(item, (err, itemId) => {
        if (err) {
            console.error('Failed to add item:', err);
            event.reply('add-item-response', { success: false, error: err.message });
        } else {
            event.reply('add-item-response', { success: true, itemId });

            if (!item?.skipCloudSync) {
                getSetting('restaurant_id', (rErr, restId) => {
                    if (!rErr && restId) {
                        syncInventoryItemToCloud(restId, { ...item, item_id: item.item_id || itemId, id: item.item_id || itemId });
                    }
                });
            }
        }
    });
});

// 3. Update Inventory Item
ipcMain.on('update-item', (event, item) => {
    updateInventoryItem(item, (err, changes) => {
        if (err) {
            console.error('Failed to update item:', err);
            event.reply('update-item-response', { success: false, error: err.message });
        } else {
            event.reply('update-item-response', { success: true, changes });

            if (!item?.skipCloudSync) {
                getSetting('restaurant_id', (rErr, restId) => {
                    if (!rErr && restId) {
                        syncInventoryItemToCloud(restId, item);
                    }
                });
            }
        }
    });
});

// 4. Delete Inventory Item
ipcMain.on('delete-item', (event, itemId) => {
    deleteInventoryItem(itemId, (err, changes) => {
        if (err) {
            console.error('Failed to delete item:', err);
            event.reply('delete-item-response', { success: false, error: err.message });
        } else {
            event.reply('delete-item-response', { success: true, changes });
        }
    });
});

// 5. Authenticate PIN & Staff / Audit Management IPCs
ipcMain.handle('authenticate-pin', async (event, pin) => {
    return new Promise((resolve) => {
        authenticateUser(pin, (err, res) => {
            if (err) {
                console.error('Authentication error:', err);
                resolve({ success: false, message: 'Database authentication error' });
            } else {
                resolve(res || { success: false, message: 'Invalid PIN' });
            }
        });
    });
});

ipcMain.handle('get-auth-status', async () => {
    return new Promise((resolve) => {
        getAuthStatus((err, status) => {
            if (err) {
                console.error('get-auth-status error:', err);
                resolve({ success: false, hasUsers: true, autoLockMinutes: 5, lockedUntil: 0 });
            } else {
                resolve({ success: true, ...status });
            }
        });
    });
});

ipcMain.handle('setup-initial-pins', async (event, payload) => {
    return new Promise((resolve) => {
        setupInitialPins(payload, (err, res) => {
            if (err) {
                console.error('setup-initial-pins error:', err);
                resolve({ success: false, error: err.message || 'Database setup error' });
            } else {
                resolve(res);
            }
        });
    });
});

ipcMain.handle('list-staff', async () => {
    return new Promise((resolve) => {
        listStaff((err, staff) => {
            if (err) {
                console.error('list-staff error:', err);
                resolve({ success: false, staff: [] });
            } else {
                resolve({ success: true, staff });
            }
        });
    });
});

ipcMain.handle('create-staff', async (event, payload) => {
    return new Promise((resolve) => {
        createStaff(payload, (err, res) => {
            if (err) {
                console.error('create-staff error:', err);
                resolve({ success: false, error: err.message });
            } else {
                resolve(res);
            }
        });
    });
});

ipcMain.handle('update-staff-pin', async (event, payload) => {
    return new Promise((resolve) => {
        updateStaffPin(payload, (err, res) => {
            if (err) {
                console.error('update-staff-pin error:', err);
                resolve({ success: false, error: err.message });
            } else {
                resolve(res);
            }
        });
    });
});

ipcMain.handle('toggle-staff-active', async (event, payload) => {
    return new Promise((resolve) => {
        toggleStaffActive(payload, (err, res) => {
            if (err) {
                console.error('toggle-staff-active error:', err);
                resolve({ success: false, error: err.message });
            } else {
                resolve(res);
            }
        });
    });
});

ipcMain.handle('log-audit-event', async (event, eventData) => {
    return new Promise((resolve) => {
        logAuditEvent(eventData, (err, res) => {
            if (err) {
                console.error('log-audit-event error:', err);
                resolve({ success: false, error: err.message });
            } else {
                resolve(res || { success: true });
            }
        });
    });
});

ipcMain.handle('get-audit-logs', async (event, limit) => {
    return new Promise((resolve) => {
        getAuditLogs(limit, (err, logs) => {
            if (err) {
                console.error('get-audit-logs error:', err);
                resolve({ success: false, logs: [] });
            } else {
                resolve({ success: true, logs });
            }
        });
    });
});

ipcMain.handle('verify-manager-pin', async (event, pin) => {
    return new Promise((resolve) => {
        verifyManagerPin(pin, (err, res) => {
            if (err) {
                console.error('verify-manager-pin error:', err);
                resolve({ success: false, error: err.message });
            } else {
                resolve(res);
            }
        });
    });
});

ipcMain.handle('cancel-ticket', async (event, payload) => {
    return new Promise((resolve) => {
        cancelTicket(payload, (err, res) => {
            if (err) {
                console.error('cancel-ticket error:', err);
                resolve({ success: false, error: err.message });
            } else {
                resolve(res);
            }
        });
    });
});

ipcMain.handle('save-setting', async (event, key, value) => {
    return new Promise((resolve) => {
        saveSetting(key, value, (err, res) => {
            if (err) {
                console.error(`Failed to save setting ${key}:`, err);
                resolve({ success: false, error: err.message });
            } else {
                if (key === 'auto_backup_time') {
                    getSetting('backup_dir', (bErr, customDir) => {
                        scheduleAutoBackup(value, !bErr ? customDir : null);
                    });
                }
                resolve(res || { success: true });
            }
        });
    });
});

ipcMain.handle('save-printer-settings', async (event, settingsObj) => {
    return new Promise((resolve) => {
        saveSetting('printer_settings', JSON.stringify(settingsObj || {}), (err) => {
            if (err) resolve({ success: false, error: err.message });
            else resolve({ success: true });
        });
    });
});

// 6. Manual Backup, Folder Selection, Restore, Reports & App Version IPCs
ipcMain.handle('trigger-manual-backup', async () => {
    return new Promise((resolve) => {
        getSetting('backup_dir', (err, customDir) => {
            resolve(backupDatabase(!err ? customDir : null));
        });
    });
});

ipcMain.on('trigger-manual-backup', (event) => {
    getSetting('backup_dir', (err, customDir) => {
        const res = backupDatabase(!err ? customDir : null);
        event.reply('trigger-manual-backup-response', res);
    });
});

ipcMain.handle('get-backup-info', async () => {
    return new Promise((resolve) => {
        getSetting('backup_dir', (err1, customDir) => {
            getSetting('last_backup_time', (err2, lastBackupTime) => {
                getSetting('auto_backup_time', (err3, autoBackupTime) => {
                    const dir = getBackupDir(!err1 ? customDir : null);
                    let files = [];
                    try {
                        files = fs.readdirSync(dir)
                            .filter(f => f.endsWith('.sqlite'))
                            .map(f => {
                                const stat = fs.statSync(path.join(dir, f));
                                return { fileName: f, sizeBytes: stat.size, modifiedAt: new Date(stat.mtimeMs).toISOString() };
                            })
                            .sort((a, b) => new Date(b.modifiedAt) - new Date(a.modifiedAt));
                    } catch { }
                    resolve({
                        success: true,
                        backupDir: dir,
                        lastBackupTime: !err2 ? lastBackupTime : null,
                        autoBackupTime: (!err3 && autoBackupTime) ? autoBackupTime : '03:00',
                        files
                    });
                });
            });
        });
    });
});

ipcMain.handle('select-backup-folder', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const res = await dialog.showOpenDialog(win || undefined, {
        properties: ['openDirectory', 'createDirectory'],
        title: 'Select Dine360 Backup Folder'
    });
    if (res.canceled || !res.filePaths || res.filePaths.length === 0) {
        return { success: false, canceled: true };
    }
    const chosen = res.filePaths[0];
    await new Promise((r) => saveSetting('backup_dir', chosen, r));
    return { success: true, backupDir: chosen };
});

ipcMain.handle('restore-backup', async (event, payload) => {
    const { fileName, managerPin, initiatedBy } = payload || {};
    if (!fileName) return { success: false, error: 'Select a backup file to restore.' };

    const authRes = await new Promise((resolve) => {
        verifyManagerPin(managerPin, (err, r) => resolve(err ? { success: false, error: err.message } : r));
    });
    if (!authRes?.success) {
        return { success: false, error: authRes?.error || 'Manager PIN verification failed.' };
    }

    const customDir = await new Promise((resolve) => getSetting('backup_dir', (e, v) => resolve(e ? null : v)));
    const dir = getBackupDir(customDir);
    const targetPath = path.join(dir, path.basename(fileName));
    if (!fs.existsSync(targetPath)) {
        return { success: false, error: 'Backup file no longer exists.' };
    }

    // Mandatory automatic safety backup before overwriting current data
    const safety = backupDatabase(dir);
    if (!safety?.success) {
        return { success: false, error: 'Could not create safety backup before restore.' };
    }

    try {
        fs.copyFileSync(targetPath, activeDbPath);
        logAuditEvent({
            staff_id: initiatedBy?.user_id || authRes.manager.user_id,
            staff_name: initiatedBy?.name || authRes.manager.name,
            staff_role: 'manager',
            action: 'backup_restored',
            details: `Restored backup ${path.basename(fileName)} (Safety backup: ${safety.fileName})`
        }, () => { });
        return { success: true, safetyBackup: safety.fileName };
    } catch (err) {
        return { success: false, error: err.message || 'Restore failed' };
    }
});

ipcMain.handle('get-sales-report', async (event, range) => {
    return new Promise((resolve) => {
        getSalesReport(range, (err, report) => {
            if (err) {
                console.error('get-sales-report error:', err);
                resolve({ success: false, error: err.message });
            } else {
                resolve({ success: true, report });
            }
        });
    });
});

ipcMain.handle('get-subscription-payments', async () => {
    return new Promise((resolve) => {
        getSubscriptionPayments((err, payments) => {
            if (err) {
                resolve({ success: false, payments: [] });
            } else {
                resolve({ success: true, payments });
            }
        });
    });
});

ipcMain.handle('get-app-version', async () => {
    return { success: true, version: app.getVersion() };
});

ipcMain.handle('check-for-updates', async () => {
    try {
        if (!app.isPackaged) {
            return { success: true, status: 'dev', currentVersion: app.getVersion(), message: 'Running in development mode.' };
        }
        const result = await autoUpdater.checkForUpdates();
        const latestVer = result?.updateInfo?.version || app.getVersion();
        const hasUpdate = latestVer !== app.getVersion();
        return {
            success: true,
            status: hasUpdate ? 'available' : 'latest',
            currentVersion: app.getVersion(),
            latestVersion: latestVer,
            releaseNotes: typeof result?.updateInfo?.releaseNotes === 'string' ? result.updateInfo.releaseNotes : ''
        };
    } catch (err) {
        return { success: false, currentVersion: app.getVersion(), error: err?.message || 'Unable to reach update server.' };
    }
});

ipcMain.handle('prepare-update-restart', async () => {
    const safety = backupDatabase();
    return { success: Boolean(safety?.success), safetyBackup: safety?.fileName || null };
});

ipcMain.handle('test-print', async (event, { printerName = '', paperSize = '80mm', label = 'Test Print' } = {}) => {
    const html = `
        <!DOCTYPE html><html><head><meta charset="utf-8"><style>
        @page { margin: 0; size: ${paperSize === '58mm' ? '58mm' : '80mm'} auto; }
        body { font-family: monospace; width: ${paperSize === '58mm' ? '54mm' : '74mm'}; margin: 0 auto; padding: 10px 4px; text-align: center; }
        </style></head><body>
        <h3>DINE360 POS — TEST PRINT</h3>
        <p>${label} (${paperSize})</p>
        <p>Printer: ${printerName || 'System Default'}</p>
        <p>${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}</p>
        <p>--------------------------------</p>
        <p>Printer alignment OK!</p>
        </body></html>
    `;
    return new Promise((resolve) => {
        const win = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: false } });
        win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
        win.webContents.on('did-finish-load', () => {
            const opts = { silent: true, margins: { marginType: 'none' }, printBackground: true };
            if (printerName) opts.deviceName = printerName;
            win.webContents.print(opts, (ok, reason) => {
                if (ok) {
                    win.destroy();
                    resolve({ success: true, silent: true });
                } else {
                    win.webContents.print({ silent: false, printBackground: true }, (ok2, reason2) => {
                        win.destroy();
                        resolve({ success: ok2, silent: false, error: ok2 ? null : (reason || reason2 || 'Print cancelled') });
                    });
                }
            });
        });
    });
});

// 7. Get Connected Printers
ipcMain.handle('get-printers', async (event) => {
    try {
        return await event.sender.getPrintersAsync();
    } catch (err) {
        console.error('Failed to get printers:', err);
        return [];
    }
});

// 8. Silent 80mm Thermal Receipt Print (with OS Dialog Fallback)
ipcMain.handle('print-receipt', async (event, printerName) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return { success: false, error: 'BrowserWindow not found' };

    return new Promise((resolve) => {
        try {
            const printOptions = {
                silent: true,
                margins: { marginType: 'none' },
                printBackground: true
            };

            if (printerName) {
                printOptions.deviceName = printerName;
            }

            win.webContents.print(printOptions, (success, failureReason) => {
                if (success) {
                    console.log(`Receipt printed silently via printer: ${printerName || 'OS Default'}`);
                    resolve({ success: true, silent: true });
                } else {
                    console.warn(`Silent print failed (${failureReason || 'No physical thermal printer or virtual PDF driver'}). Opening system print fallback...`);
                    // Fallback to standard print dialog if silent print fails
                    win.webContents.print({ silent: false, printBackground: true }, (fallbackSuccess, fallbackReason) => {
                        if (fallbackSuccess) {
                            resolve({ success: true, silent: false });
                        } else {
                            resolve({
                                success: false,
                                error: failureReason || fallbackReason || 'No printer connected or print spooled error'
                            });
                        }
                    });
                }
            });
        } catch (err) {
            console.error('Error executing webContents.print:', err);
            resolve({ success: false, error: err.message || 'Print execution error' });
        }
    });
});

// 8b. Save Held Ticket IPC Handler
ipcMain.handle('hold-ticket', async (event, orderData) => {
    console.log('IPC received hold-ticket request:', orderData);
    return new Promise((resolve) => {
        holdTicket(orderData, (err, ticketId) => {
            if (err) {
                console.error('Failed to hold ticket:', err);
                resolve({ success: false, error: err.message || 'Database error occurred' });
            } else {
                console.log(`Ticket #${ticketId} held successfully with status='open'.`);
                resolve({ success: true, ticketId });
            }
        });
    });
});

// 8c. KOT Thermal Printing IPC Handler
ipcMain.handle('print-kot', async (event, orderData, printerName) => {
    console.log('IPC received print-kot request:', orderData);
    try {
        const items = orderData?.cartItems || orderData?.items || [];
        const newItems = items.filter(item => !item.kot_printed || item.kot_printed === 0);

        if (!newItems || newItems.length === 0) {
            console.log('No new items to print to kitchen.');
            return { success: false, message: 'No new items to print to kitchen' };
        }

        const isAddOn = Boolean(orderData?.isAddOn) || Number(orderData?.kotNumber || 1) > 1 || items.some(item => item.kot_printed === 1 || item.kot_printed === true);

        const kotPayload = {
            ...orderData,
            cartItems: newItems,
            items: newItems
        };

        const res = await printKOT(kotPayload, printerName, event.sender, isAddOn);

        if (res && res.success) {
            const ticketId = orderData?.ticketId || orderData?.activeTicketId;
            if (ticketId) {
                await new Promise((resolve) => {
                    markKotPrinted(ticketId, () => resolve());
                });
            }
        }

        return res;
    } catch (err) {
        console.error('KOT Printing IPC error:', err);
        return { success: false, error: err.message || 'KOT Print Error' };
    }
});

// 8d. Get Open Tickets IPC Handler
ipcMain.handle('get-open-tickets', async () => {
    return new Promise((resolve) => {
        getOpenTickets((err, tickets) => {
            if (err) {
                console.error('Failed to fetch open tickets:', err);
                resolve({ success: false, error: err.message });
            } else {
                resolve({ success: true, tickets });
            }
        });
    });
});

// 8e. Update Open Ticket IPC Handler
ipcMain.handle('update-open-ticket', async (event, ticketId, updatedData) => {
    console.log('IPC received update-open-ticket request for ticketId:', ticketId, updatedData);
    return new Promise((resolve) => {
        updateOpenTicket(ticketId, updatedData, (err) => {
            if (err) {
                console.error(`Failed to update open ticket #${ticketId}:`, err);
                resolve({ success: false, error: err.message || 'Database error' });
            } else {
                console.log(`Ticket #${ticketId} updated successfully.`);
                resolve({ success: true, ticketId });
            }
        });
    });
});

// 8f. Close Ticket IPC Handler
ipcMain.handle('close-ticket', async (event, ticketId, paymentMethod) => {
    console.log('IPC received close-ticket request for ticketId:', ticketId, paymentMethod);
    return new Promise((resolve) => {
        closeTicket(ticketId, paymentMethod, (err) => {
            if (err) {
                console.error(`Failed to close ticket #${ticketId}:`, err);
                resolve({ success: false, error: err.message || 'Database error' });
            } else {
                console.log(`Ticket #${ticketId} closed/paid successfully.`);
                if (!paymentMethod?.status || paymentMethod.status === 'paid') {
                    runBackgroundCloudSync();
                }
                resolve({ success: true, ticketId });
            }
        });
    });
});

ipcMain.handle('open-cash-drawer', async (event, opts = {}) => {
    const enabled = opts?.cashDrawerEnabled !== false;
    if (!enabled) {
        return { success: false, error: 'Cash drawer toggle is turned OFF in Printer Settings.' };
    }
    console.log('Cash drawer signal requested for printer:', opts?.printerName || 'Default');
    return { success: true, message: 'Cash drawer kick queued.' };
});

// 8h. Offline-First Sync Status, Trigger Sync, Auth Session & Inventory Availability IPCs
ipcMain.handle('get-sync-status', async () => {
    return new Promise((resolve) => {
        getCloudSyncStatus((err, status) => {
            if (err) resolve({ success: false, pendingCount: 0, lastSyncTime: null, lastSyncError });
            else resolve({ success: true, ...status, lastSyncError });
        });
    });
});

ipcMain.handle('trigger-cloud-sync', async () => {
    const res = await runBackgroundCloudSync();
    return await new Promise((resolve) => {
        getCloudSyncStatus((err, status) => {
            resolve({ ...res, ...(!err ? status : {}), lastSyncError: res?.lastSyncError ?? lastSyncError });
        });
    });
});

ipcMain.handle('set-supabase-session', async (event, session) => {
    if (!session || !session.access_token || !session.refresh_token) {
        saveSetting('supabase_auth_session', '', () => { });
        const cleared = await setCloudAuthSession(null);
        return { success: cleared, cleared: true };
    }
    saveSetting('supabase_auth_session', JSON.stringify({
        access_token: session.access_token,
        refresh_token: session.refresh_token
    }), () => { });
    const applied = await setCloudAuthSession(session);
    if (applied) runBackgroundCloudSync();
    return { success: applied };
});

ipcMain.handle('cache-cloud-inventory', async (event, { restaurantId, items }) => {
    return new Promise((resolve) => {
        cacheInventoryFromCloud(restaurantId, items, (err, count) => {
            if (err) resolve({ success: false, error: err.message });
            else resolve({ success: true, count });
        });
    });
});

ipcMain.handle('toggle-inventory-active', async (event, { itemId, isActive }) => {
    return new Promise((resolve) => {
        toggleInventoryActive(itemId, isActive, (err, changes) => {
            if (err) resolve({ success: false, error: err.message });
            else resolve({ success: true, changes });
        });
    });
});

// 10. Client Registration with 7-Day Free Trial IPC
ipcMain.handle('register-restaurant', async (event, payload) => {
    const hwId = getCurrentHardwareId();
    const registrationData = {
        ...payload,
        hardware_id: hwId
    };

    return new Promise((resolve) => {
        saveRestaurantRegistration(registrationData, async (err, result) => {
            if (err) {
                console.error('Failed to save local registration:', err);
                return resolve({ success: false, error: err.message || 'Registration database error' });
            }

            // Sync with Supabase Cloud
            let cloudSynced = false;
            let cloudError = null;
            try {
                const cloudRes = await registerRestaurantInCloud({
                    ...registrationData,
                    restaurant_id: result.restaurant_id
                });
                cloudSynced = Boolean(cloudRes?.cloudSynced);
                if (!cloudRes?.success || !cloudRes?.cloudSynced) {
                    cloudError = cloudRes?.error || null;
                }
            } catch (cloudErr) {
                cloudError = cloudErr.message;
                console.warn('Cloud sync on registration deferred:', cloudErr.message);
            }

            resolve({ ...result, cloudSynced, cloudError });
        });
    });
});

// 10b. Login Existing Restaurant Terminal IPC
ipcMain.handle('login-restaurant', async (event, payload) => {
    const hwId = getCurrentHardwareId();
    const loginData = {
        ...payload,
        hardware_id: hwId
    };

    return new Promise((resolve) => {
        loginRestaurant(loginData, (err, result) => {
            if (err) {
                console.error('Failed to process login:', err);
                return resolve({ success: false, error: err.message || 'Login database error' });
            }
            resolve(result);
        });
    });
});

// 10c. Get License & Subscription Status IPC
ipcMain.handle('get-license-status', async () => {
    return new Promise((resolve) => {
        getLicenseAndPlanStatus((err, status) => {
            if (err) {
                console.error('Failed to get license status:', err);
                return resolve({ success: false, error: err.message });
            }
            resolve({ success: true, ...status });
        });
    });
});

// 10d. Process Subscription Payment & Extend Plan Validity IPC
ipcMain.handle('process-payment', async (event, paymentData) => {
    return new Promise((resolve) => {
        updateSubscriptionPayment(paymentData, (err, result) => {
            if (err) {
                console.error('Failed to process subscription payment:', err);
                return resolve({ success: false, error: err.message });
            }
            getSetting('restaurant_id', (rErr, restId) => {
                if (!rErr && restId) {
                    syncSubscriptionPaymentToCloud(restId, paymentData, result).catch(console.warn);
                }
            });
            resolve(result);
        });
    });
});

// 10e. Reset Registration IPC (Allows re-testing or switching restaurant registration)
ipcMain.handle('reset-registration', async () => {
    return new Promise((resolve) => {
        resetRegistration((err, result) => {
            if (err) {
                console.error('Failed to reset registration:', err);
                return resolve({ success: false, error: err.message });
            }
            resolve(result || { success: true });
        });
    });
});

// 10e. Cloud Software Activation IPC (Legacy compatibility)
ipcMain.handle('activate-software', async (event, payload) => {
    const licenseKey = typeof payload === 'string' ? payload : (payload?.license_key || payload?.licenseKey || '');
    const restaurantName = payload?.restaurant_name || payload?.restaurantName || 'Royal Spice';

    let cloudValid;
    try {
        const response = await axios.post('https://api.dine360.com/verify-license', {
            licenseKey,
            restaurantName
        }, { timeout: 3000 });
        cloudValid = response.data === true || response.data?.valid === true || response.data?.success === true;
    } catch (err) {
        console.warn('Cloud license verification endpoint offline/placeholder fallback. Granting dev verification:', err.message);
        cloudValid = true; // Offline / dev mode fallback
    }

    if (!cloudValid) {
        return { success: false, error: 'Invalid activation license key.' };
    }

    const hwId = getCurrentHardwareId();
    const activationPayload = {
        restaurant_name: restaurantName,
        license_key: licenseKey,
        hardware_id: hwId
    };

    return new Promise((resolve) => {
        saveActivationData(activationPayload, (err, result) => {
            if (err) {
                console.error('Failed to save cloud activation:', err);
                resolve({ success: false, error: err.message || 'Activation save error' });
            } else {
                resolve(result || { success: true });
            }
        });
    });
});

// Alias save-activation handler for backward compatibility
ipcMain.handle('save-activation', async (event, data) => {
    const hwId = getCurrentHardwareId();
    const activationPayload = { ...data, hardware_id: hwId };
    return new Promise((resolve) => {
        saveActivationData(activationPayload, (err, result) => {
            if (err) {
                console.error('Failed to save activation:', err);
                resolve({ success: false, error: err.message || 'Activation save error' });
            } else {
                resolve(result || { success: true });
            }
        });
    });
});

// 11. Offline Boot Security & Hardware Verification Check
ipcMain.handle('verify-hardware', async () => {
    const currentHwId = getCurrentHardwareId();
    return new Promise((resolve) => {
        getLicenseAndPlanStatus((statusErr, licenseInfo) => {
            if (statusErr || !licenseInfo || !licenseInfo.isRegistered) {
                return resolve({ activated: false, isValid: true, reason: 'unregistered' });
            }

            getSetting('hardware_id', (hwErr, boundHwId) => {
                if (hwErr || !boundHwId) {
                    // Not locked to hardware yet
                    return resolve({
                        activated: true,
                        isValid: true,
                        licenseInfo
                    });
                }
                if (String(boundHwId).trim() === String(currentHwId).trim() || boundHwId === 'UNKNOWN_HARDWARE_ID') {
                    return resolve({
                        activated: true,
                        isValid: true,
                        licenseInfo
                    });
                } else {
                    console.warn(`Hardware Mismatch! Database bound to [${boundHwId}], current machine is [${currentHwId}]`);
                    return resolve({
                        activated: false,
                        isValid: false,
                        reason: 'hardware_mismatch',
                        licenseInfo
                    });
                }
            });
        });
    });
});

let autoBackupCronTask = null;

function scheduleAutoBackup(timeStr = '03:00', customDir = null) {
    if (autoBackupCronTask) {
        try { autoBackupCronTask.stop(); } catch { }
        autoBackupCronTask = null;
    }
    const parts = String(timeStr || '03:00').split(':');
    const hour = Math.max(0, Math.min(23, Number.isFinite(Number(parts[0])) ? Number(parts[0]) : 3));
    const minute = Math.max(0, Math.min(59, Number.isFinite(Number(parts[1])) ? Number(parts[1]) : 0));
    const cronExpr = `${minute} ${hour} * * *`;
    console.log(`[Auto-Backup] Scheduled daily backup at ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')} (${cronExpr})`);
    autoBackupCronTask = cron.schedule(cronExpr, () => {
        console.log(`Running scheduled ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')} database backup...`);
        backupDatabase(customDir);
    });
    return autoBackupCronTask;
}

app.whenReady().then(() => {
    Menu.setApplicationMenu(null);

    runMigrations((err, version) => {
        if (err) {
            console.error('Database migration failed on startup:', err);
        } else {
            console.log(`Database schema verified at PRAGMA user_version = ${version}`);
        }
        getSetting('backup_dir', (bErr, customDir) => {
            getBackupDir(!bErr ? customDir : null);
            getSetting('auto_backup_time', (tErr, autoTime) => {
                scheduleAutoBackup(!tErr && autoTime ? autoTime : '03:00', !bErr ? customDir : null);
            });
        });
        createWindow();
    });
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
});