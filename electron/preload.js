import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('electronAPI', {
    saveTicket: (orderData) => ipcRenderer.send('save-ticket', orderData),
    onSaveTicketResponse: (callback) => {
        const handler = (event, response) => callback(response);
        ipcRenderer.on('save-ticket-response', handler);
        return () => ipcRenderer.removeListener('save-ticket-response', handler);
    },
    getDashboardData: () => ipcRenderer.send('get-dashboard-data'),
    onDashboardDataResponse: (callback) => {
        const handler = (event, response) => callback(response);
        ipcRenderer.on('get-dashboard-data-response', handler);
        return () => ipcRenderer.removeListener('get-dashboard-data-response', handler);
    },
    getInventory: () => ipcRenderer.send('get-inventory'),
    onGetInventoryResponse: (callback) => {
        const handler = (event, response) => callback(response);
        ipcRenderer.on('get-inventory-response', handler);
        return () => ipcRenderer.removeListener('get-inventory-response', handler);
    },
    addItem: (item) => ipcRenderer.send('add-item', item),
    onAddItemResponse: (callback) => {
        const handler = (event, response) => callback(response);
        ipcRenderer.on('add-item-response', handler);
        return () => ipcRenderer.removeListener('add-item-response', handler);
    },
    updateItem: (item) => ipcRenderer.send('update-item', item),
    onUpdateItemResponse: (callback) => {
        const handler = (event, response) => callback(response);
        ipcRenderer.on('update-item-response', handler);
        return () => ipcRenderer.removeListener('update-item-response', handler);
    },
    deleteItem: (itemId) => ipcRenderer.send('delete-item', itemId),
    onDeleteItemResponse: (callback) => {
        const handler = (event, response) => callback(response);
        ipcRenderer.on('delete-item-response', handler);
        return () => ipcRenderer.removeListener('delete-item-response', handler);
    },
    authenticatePin: (pin) => ipcRenderer.invoke('authenticate-pin', pin),
    getAuthStatus: () => ipcRenderer.invoke('get-auth-status'),
    setupInitialPins: (payload) => ipcRenderer.invoke('setup-initial-pins', payload),
    listStaff: () => ipcRenderer.invoke('list-staff'),
    createStaff: (payload) => ipcRenderer.invoke('create-staff', payload),
    updateStaffPin: (payload) => ipcRenderer.invoke('update-staff-pin', payload),
    toggleStaffActive: (payload) => ipcRenderer.invoke('toggle-staff-active', payload),
    logAuditEvent: (eventData) => ipcRenderer.invoke('log-audit-event', eventData),
    getAuditLogs: (limit) => ipcRenderer.invoke('get-audit-logs', limit),
    verifyManagerPin: (pin) => ipcRenderer.invoke('verify-manager-pin', pin),
    cancelTicket: (payload) => ipcRenderer.invoke('cancel-ticket', payload),
    saveSetting: (key, value) => ipcRenderer.invoke('save-setting', key, value),
    savePrinterSettings: (settings) => ipcRenderer.invoke('save-printer-settings', settings),
    onAuthenticatePinResponse: (callback) => {
        const handler = (event, response) => callback(response);
        ipcRenderer.on('authenticate-pin-response', handler);
        return () => ipcRenderer.removeListener('authenticate-pin-response', handler);
    },
    triggerManualBackup: () => ipcRenderer.invoke('trigger-manual-backup'),
    getBackupInfo: () => ipcRenderer.invoke('get-backup-info'),
    selectBackupFolder: () => ipcRenderer.invoke('select-backup-folder'),
    restoreBackup: (payload) => ipcRenderer.invoke('restore-backup', payload),
    getSalesReport: (range) => ipcRenderer.invoke('get-sales-report', range),
    getSubscriptionPayments: () => ipcRenderer.invoke('get-subscription-payments'),
    getAppVersion: () => ipcRenderer.invoke('get-app-version'),
    checkForUpdates: () => ipcRenderer.invoke('check-for-updates'),
    prepareUpdateRestart: () => ipcRenderer.invoke('prepare-update-restart'),
    testPrint: (opts) => ipcRenderer.invoke('test-print', opts),
    getPrinters: () => ipcRenderer.invoke('get-printers'),
    printReceipt: (printerName) => ipcRenderer.invoke('print-receipt', printerName),
    holdTicket: (orderData) => ipcRenderer.invoke('hold-ticket', orderData),
    printKot: (orderData, printerName) => ipcRenderer.invoke('print-kot', orderData, printerName),
    getOpenTickets: () => ipcRenderer.invoke('get-open-tickets'),
    updateOpenTicket: (ticketId, updatedData) => ipcRenderer.invoke('update-open-ticket', ticketId, updatedData),
    closeTicket: (ticketId, paymentMethod) => ipcRenderer.invoke('close-ticket', ticketId, paymentMethod),
    openCashDrawer: () => ipcRenderer.invoke('open-cash-drawer'),
    getSyncStatus: () => ipcRenderer.invoke('get-sync-status'),
    triggerCloudSync: () => ipcRenderer.invoke('trigger-cloud-sync'),
    setSupabaseSession: (session) => ipcRenderer.invoke('set-supabase-session', session),
    cacheCloudInventory: (payload) => ipcRenderer.invoke('cache-cloud-inventory', payload),
    toggleInventoryActive: (payload) => ipcRenderer.invoke('toggle-inventory-active', payload),
    onSyncStatusUpdated: (callback) => {
        const handler = (event, status) => callback(status);
        ipcRenderer.on('sync-status-updated', handler);
        return () => ipcRenderer.removeListener('sync-status-updated', handler);
    },
    getSetting: (key) => ipcRenderer.invoke('get-setting', key),
    registerRestaurant: (data) => ipcRenderer.invoke('register-restaurant', data),
    loginRestaurant: (data) => ipcRenderer.invoke('login-restaurant', data),
    getLicenseStatus: () => ipcRenderer.invoke('get-license-status'),
    processPayment: (paymentData) => ipcRenderer.invoke('process-payment', paymentData),
    resetRegistration: () => ipcRenderer.invoke('reset-registration'),
    saveActivation: (data) => ipcRenderer.invoke('save-activation', data),
    activateSoftware: (data) => ipcRenderer.invoke('activate-software', data),
    verifyHardware: () => ipcRenderer.invoke('verify-hardware'),
    onUpdateAvailable: (callback) => {
        const handler = (event, info) => callback(info);
        ipcRenderer.on('update-available', handler);
        return () => ipcRenderer.removeListener('update-available', handler);
    },
    onUpdateProgress: (callback) => {
        const handler = (event, percent) => callback(percent);
        ipcRenderer.on('update-progress', handler);
        return () => ipcRenderer.removeListener('update-progress', handler);
    },
    onUpdateDownloaded: (callback) => {
        const handler = (event, info) => callback(info);
        ipcRenderer.on('update-downloaded', handler);
        return () => ipcRenderer.removeListener('update-downloaded', handler);
    },
    restartAndInstallUpdate: () => ipcRenderer.send('restart-and-install-update')
});
