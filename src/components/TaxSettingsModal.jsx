import { useState, useEffect } from 'react';
import { DEFAULT_TAX_SETTINGS, saveTaxSettings } from '../utils/taxSettings';
import { logAuditEvent } from '../utils/authService';

export default function TaxSettingsModal({ isOpen, onClose, restaurantId, currentSettings, currentUser, onSaved }) {
    const [form, setForm] = useState({ ...DEFAULT_TAX_SETTINGS, ...(currentSettings || {}) });
    const [isSaving, setIsSaving] = useState(false);

    useEffect(() => {
        if (isOpen) {
            setForm({ ...DEFAULT_TAX_SETTINGS, ...(currentSettings || {}) });
        }
    }, [isOpen, currentSettings]);

    if (!isOpen) return null;

    const handleSubmit = async (e) => {
        e.preventDefault();
        setIsSaving(true);
        try {
            const saved = await saveTaxSettings(restaurantId, form);
            await logAuditEvent({
                staff_id: currentUser?.user_id,
                staff_name: currentUser?.name || 'Manager',
                staff_role: currentUser?.role || 'manager',
                action: 'tax_settings_updated',
                details: `GST: ${saved.gstEnabled ? `${saved.cgstRate}% + ${saved.sgstRate}% (${saved.taxInclusive ? 'Inclusive' : 'Exclusive'})` : 'OFF'} | Round-Off: ${saved.roundOffEnabled ? 'ON' : 'OFF'} | Service: ${saved.serviceChargeRate}%`
            });
            if (onSaved) onSaved(saved);
            onClose();
        } finally {
            setIsSaving(false);
        }
    };

    return (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
            <div className="bg-white rounded-2xl shadow-2xl border border-gray-200 w-full max-w-md overflow-hidden text-gray-900">
                <div className="p-5 bg-slate-900 text-white flex items-center justify-between">
                    <div>
                        <h3 className="text-lg font-black flex items-center gap-2">
                            <span>⚙️</span> Tax (GST) & Round-Off Settings
                        </h3>
                        <p className="text-xs text-slate-400">
                            New bills use these rates automatically. Old settled bills stay unchanged.
                        </p>
                    </div>
                    <button
                        type="button"
                        onClick={onClose}
                        className="w-8 h-8 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white flex items-center justify-center font-bold cursor-pointer"
                    >
                        ✕
                    </button>
                </div>

                <form onSubmit={handleSubmit} className="p-5 space-y-4">
                    <div className="flex items-center justify-between p-3 rounded-xl bg-gray-50 border border-gray-200">
                        <div>
                            <span className="text-sm font-bold text-gray-900 block">Enable GST</span>
                            <span className="text-xs text-gray-500">Apply CGST & SGST on new bills</span>
                        </div>
                        <input
                            type="checkbox"
                            checked={form.gstEnabled}
                            onChange={(e) => setForm(prev => ({ ...prev, gstEnabled: e.target.checked }))}
                            className="w-5 h-5 accent-orange-500 cursor-pointer"
                        />
                    </div>

                    {form.gstEnabled && (
                        <>
                            <div className="grid grid-cols-2 gap-3">
                                <div>
                                    <label className="block text-xs font-bold text-gray-700 mb-1">CGST (%)</label>
                                    <input
                                        type="number"
                                        min="0"
                                        max="28"
                                        step="0.5"
                                        value={form.cgstRate}
                                        onChange={(e) => setForm(prev => ({ ...prev, cgstRate: Number(e.target.value) }))}
                                        className="w-full border border-gray-300 rounded-xl px-3 py-2 text-sm font-bold"
                                    />
                                </div>
                                <div>
                                    <label className="block text-xs font-bold text-gray-700 mb-1">SGST (%)</label>
                                    <input
                                        type="number"
                                        min="0"
                                        max="28"
                                        step="0.5"
                                        value={form.sgstRate}
                                        onChange={(e) => setForm(prev => ({ ...prev, sgstRate: Number(e.target.value) }))}
                                        className="w-full border border-gray-300 rounded-xl px-3 py-2 text-sm font-bold"
                                    />
                                </div>
                            </div>

                            <div className="flex items-center justify-between p-3 rounded-xl bg-gray-50 border border-gray-200">
                                <div>
                                    <span className="text-sm font-bold text-gray-900 block">Tax Inclusive Menu Prices</span>
                                    <span className="text-xs text-gray-500">Extract GST from prices instead of adding extra</span>
                                </div>
                                <input
                                    type="checkbox"
                                    checked={form.taxInclusive}
                                    onChange={(e) => setForm(prev => ({ ...prev, taxInclusive: e.target.checked }))}
                                    className="w-5 h-5 accent-orange-500 cursor-pointer"
                                />
                            </div>
                        </>
                    )}

                    <div className="grid grid-cols-2 gap-3">
                        <div className="p-3 rounded-xl bg-gray-50 border border-gray-200 flex items-center justify-between">
                            <div>
                                <span className="text-xs font-bold text-gray-900 block">Round-Off</span>
                                <span className="text-[11px] text-gray-500">Nearest ₹1</span>
                            </div>
                            <input
                                type="checkbox"
                                checked={form.roundOffEnabled}
                                onChange={(e) => setForm(prev => ({ ...prev, roundOffEnabled: e.target.checked }))}
                                className="w-5 h-5 accent-orange-500 cursor-pointer"
                            />
                        </div>
                        <div>
                            <label className="block text-xs font-bold text-gray-700 mb-1">Service Charge (%)</label>
                            <input
                                type="number"
                                min="0"
                                max="20"
                                step="0.5"
                                value={form.serviceChargeRate}
                                onChange={(e) => setForm(prev => ({ ...prev, serviceChargeRate: Number(e.target.value) }))}
                                className="w-full border border-gray-300 rounded-xl px-3 py-2 text-sm font-bold"
                            />
                        </div>
                    </div>

                    <div className="flex gap-2 pt-2">
                        <button
                            type="button"
                            onClick={onClose}
                            className="px-4 py-2.5 rounded-xl border border-gray-300 text-xs font-bold text-gray-700 hover:bg-gray-100 cursor-pointer"
                        >
                            Cancel
                        </button>
                        <button
                            type="submit"
                            disabled={isSaving}
                            className="flex-1 py-2.5 rounded-xl bg-orange-500 hover:bg-orange-600 text-white text-xs font-black uppercase tracking-wider cursor-pointer shadow-sm"
                        >
                            {isSaving ? 'Saving...' : 'Save Tax Settings'}
                        </button>
                    </div>
                </form>
            </div>
        </div>
    );
}
