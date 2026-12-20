import { useState, useEffect, useCallback } from 'react';
import {
    listStaff,
    createStaff,
    updateStaffPin,
    toggleStaffActive,
    getAuditLogs
} from '../utils/authService';

const ROLE_BADGES = {
    manager: 'bg-amber-100 text-amber-900 border-amber-300',
    cashier: 'bg-emerald-100 text-emerald-900 border-emerald-300'
};

export default function StaffAuditModal({ isOpen, onClose, currentUser }) {
    const [tab, setTab] = useState('staff'); // 'staff' | 'audit'
    const [staffList, setStaffList] = useState([]);
    const [auditLogs, setAuditLogs] = useState([]);
    const [loading, setLoading] = useState(false);
    const [statusMsg, setStatusMsg] = useState(null);

    // New staff form
    const [newName, setNewName] = useState('');
    const [newRole, setNewRole] = useState('cashier');
    const [newPin, setNewPin] = useState('');

    // Change PIN inline state
    const [editingPinUserId, setEditingPinUserId] = useState(null);
    const [replacementPin, setReplacementPin] = useState('');

    const showFeedback = (text, isError = false) => {
        setStatusMsg({ text, isError });
        setTimeout(() => setStatusMsg(null), 3500);
    };

    const loadAllData = useCallback(async () => {
        setLoading(true);
        try {
            const [staff, logs] = await Promise.all([
                listStaff(),
                getAuditLogs(100)
            ]);
            setStaffList(staff || []);
            setAuditLogs(logs || []);
        } catch (err) {
            console.error('Error loading staff/audit data:', err);
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        if (isOpen) {
            loadAllData();
        }
    }, [isOpen, loadAllData]);

    if (!isOpen) return null;

    const handleAddStaff = async (e) => {
        e.preventDefault();
        const res = await createStaff({
            name: newName,
            role: newRole,
            pin: newPin,
            actor: currentUser
        });
        if (res?.success) {
            setNewName('');
            setNewPin('');
            showFeedback('Staff member added & logged.');
            loadAllData();
        } else {
            showFeedback(res?.error || 'Could not add staff.', true);
        }
    };

    const handleChangePin = async (userId) => {
        const res = await updateStaffPin({
            userId,
            newPin: replacementPin,
            actor: currentUser
        });
        if (res?.success) {
            setEditingPinUserId(null);
            setReplacementPin('');
            showFeedback('PIN updated & logged to audit history.');
            loadAllData();
        } else {
            showFeedback(res?.error || 'Could not update PIN.', true);
        }
    };

    const handleToggleActive = async (member) => {
        const res = await toggleStaffActive({
            userId: member.user_id,
            isActive: member.is_active === 0,
            actor: currentUser
        });
        if (res?.success) {
            showFeedback(`${member.name} ${member.is_active === 0 ? 'enabled' : 'disabled'}.`);
            loadAllData();
        } else {
            showFeedback(res?.error || 'Could not update staff status.', true);
        }
    };

    const formatIstTime = (ts) => {
        if (!ts) return '';
        try {
            const normalized = String(ts).includes('T') ? ts : `${String(ts).replace(' ', 'T')}Z`;
            return new Date(normalized).toLocaleString('en-IN', {
                timeZone: 'Asia/Kolkata',
                day: '2-digit',
                month: 'short',
                hour: '2-digit',
                minute: '2-digit',
                hour12: true
            });
        } catch {
            return String(ts);
        }
    };

    return (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
            <div className="bg-white rounded-2xl shadow-2xl border border-gray-200 w-full max-w-3xl max-h-[90vh] flex flex-col overflow-hidden text-gray-900">
                {/* Header */}
                <div className="p-5 border-b border-gray-200 flex items-center justify-between bg-slate-900 text-white">
                    <div>
                        <h3 className="text-lg font-black flex items-center gap-2">
                            <span>🛡️</span> Staff, PINs & Security Audit Log
                        </h3>
                        <p className="text-xs text-slate-400">
                            Manage Manager & Cashier PINs & inspect security events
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

                {/* Tab Switcher + Feedback */}
                <div className="px-5 pt-4 pb-3 border-b border-gray-200 flex flex-wrap items-center justify-between gap-3 bg-gray-50">
                    <div className="flex bg-gray-200/80 p-1 rounded-xl">
                        <button
                            type="button"
                            onClick={() => setTab('staff')}
                            className={`px-4 py-1.5 rounded-lg text-xs font-bold cursor-pointer transition-all ${
                                tab === 'staff' ? 'bg-white shadow text-gray-900' : 'text-gray-600 hover:text-gray-900'
                            }`}
                        >
                            👥 Staff & PINs ({staffList.length})
                        </button>
                        <button
                            type="button"
                            onClick={() => setTab('audit')}
                            className={`px-4 py-1.5 rounded-lg text-xs font-bold cursor-pointer transition-all ${
                                tab === 'audit' ? 'bg-white shadow text-gray-900' : 'text-gray-600 hover:text-gray-900'
                            }`}
                        >
                            📜 Audit Log ({auditLogs.length})
                        </button>
                    </div>
                </div>

                {statusMsg && (
                    <div className={`mx-5 mt-3 px-4 py-2 rounded-xl text-xs font-bold text-center border ${
                        statusMsg.isError
                            ? 'bg-rose-50 text-rose-700 border-rose-200'
                            : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                    }`}>
                        {statusMsg.text}
                    </div>
                )}

                {/* Body */}
                <div className="flex-1 overflow-y-auto p-5 space-y-5">
                    {loading ? (
                        <div className="py-12 text-center text-sm text-gray-500">Loading security records...</div>
                    ) : tab === 'staff' ? (
                        <>
                            {/* Add Staff Form */}
                            <form onSubmit={handleAddStaff} className="p-4 rounded-xl bg-orange-50/60 border border-orange-200 space-y-3">
                                <h4 className="text-xs font-black uppercase tracking-wider text-orange-900">
                                    ➕ Add New Staff Member
                                </h4>
                                <div className="grid grid-cols-1 sm:grid-cols-4 gap-2.5">
                                    <input
                                        type="text"
                                        value={newName}
                                        onChange={(e) => setNewName(e.target.value)}
                                        placeholder="Staff Name"
                                        className="bg-white border border-gray-300 rounded-lg px-3 py-2 text-xs font-semibold"
                                        required
                                    />
                                    <select
                                        value={newRole}
                                        onChange={(e) => setNewRole(e.target.value)}
                                        className="bg-white border border-gray-300 rounded-lg px-3 py-2 text-xs font-bold cursor-pointer"
                                    >
                                        <option value="cashier">Cashier (POS & Settle)</option>
                                        <option value="manager">Manager (Full Access)</option>
                                    </select>
                                    <input
                                        type="password"
                                        inputMode="numeric"
                                        maxLength={4}
                                        value={newPin}
                                        onChange={(e) => setNewPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
                                        placeholder="4-digit PIN"
                                        className="bg-white border border-gray-300 rounded-lg px-3 py-2 text-xs font-mono tracking-widest"
                                        required
                                    />
                                    <button
                                        type="submit"
                                        className="bg-orange-500 hover:bg-orange-600 text-white font-bold text-xs rounded-lg px-4 py-2 cursor-pointer shadow-xs"
                                    >
                                        Create PIN
                                    </button>
                                </div>
                                <p className="text-[11px] text-gray-500">
                                    Roles: <strong>Manager</strong> (Full Access) • <strong>Cashier</strong> (POS Billing & Settle Only).
                                </p>
                            </form>

                            {/* Staff Table */}
                            <div className="space-y-2.5">
                                {staffList.map(member => {
                                    const isActive = member.is_active !== 0;
                                    const isEditing = editingPinUserId === member.user_id;
                                    return (
                                        <div
                                            key={member.user_id}
                                            className={`p-3.5 rounded-xl border flex flex-wrap items-center justify-between gap-3 ${
                                                isActive ? 'bg-white border-gray-200' : 'bg-gray-100 border-gray-200 opacity-70'
                                            }`}
                                        >
                                            <div className="flex items-center gap-3">
                                                <div className="w-9 h-9 rounded-full bg-slate-100 flex items-center justify-center font-bold text-slate-700 text-sm">
                                                    {member.name?.charAt(0).toUpperCase()}
                                                </div>
                                                <div>
                                                    <div className="flex items-center gap-2">
                                                        <span className="font-bold text-sm text-gray-900">{member.name}</span>
                                                        <span className={`text-[10px] font-bold uppercase px-2 py-0.5 rounded-full border ${ROLE_BADGES[member.role] || 'bg-gray-100 text-gray-700'}`}>
                                                            {member.role}
                                                        </span>
                                                        {!isActive && (
                                                            <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded-full bg-rose-100 text-rose-700 border border-rose-200">
                                                                Disabled
                                                            </span>
                                                        )}
                                                    </div>
                                                    <p className="text-[11px] text-gray-400">
                                                        {member.role === 'manager'
                                                            ? 'Full access (POS, Dashboard, Inventory, Tables, Staff, Audit)'
                                                            : 'POS Billing, Print Bill & Settle only'}
                                                    </p>
                                                </div>
                                            </div>

                                            <div className="flex items-center gap-2">
                                                {isEditing ? (
                                                    <div className="flex items-center gap-1.5">
                                                        <input
                                                            type="password"
                                                            inputMode="numeric"
                                                            maxLength={4}
                                                            value={replacementPin}
                                                            onChange={(e) => setReplacementPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
                                                            placeholder="New PIN"
                                                            className="w-24 border border-orange-400 rounded-lg px-2 py-1 text-xs font-mono tracking-widest"
                                                        />
                                                        <button
                                                            type="button"
                                                            onClick={() => handleChangePin(member.user_id)}
                                                            className="px-2.5 py-1 bg-emerald-600 text-white text-xs font-bold rounded-lg cursor-pointer"
                                                        >
                                                            Save
                                                        </button>
                                                        <button
                                                            type="button"
                                                            onClick={() => { setEditingPinUserId(null); setReplacementPin(''); }}
                                                            className="px-2 py-1 bg-gray-200 text-gray-700 text-xs font-bold rounded-lg cursor-pointer"
                                                        >
                                                            Cancel
                                                        </button>
                                                    </div>
                                                ) : (
                                                    <button
                                                        type="button"
                                                        onClick={() => { setEditingPinUserId(member.user_id); setReplacementPin(''); }}
                                                        className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold rounded-lg cursor-pointer"
                                                    >
                                                        🔑 Change PIN
                                                    </button>
                                                )}

                                                <button
                                                    type="button"
                                                    onClick={() => handleToggleActive(member)}
                                                    className={`px-3 py-1.5 text-xs font-bold rounded-lg cursor-pointer ${
                                                        isActive
                                                            ? 'bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200'
                                                            : 'bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200'
                                                    }`}
                                                >
                                                    {isActive ? 'Disable' : 'Enable'}
                                                </button>
                                            </div>
                                        </div>
                                    );
                                })}
                            </div>
                        </>
                    ) : (
                        <div className="space-y-2">
                            {auditLogs.length === 0 ? (
                                <p className="text-center py-10 text-sm text-gray-400">No security or audit events logged yet.</p>
                            ) : (
                                auditLogs.map(log => (
                                    <div key={log.id} className="p-3 rounded-xl border border-gray-200 bg-gray-50/70 flex items-start justify-between gap-3 text-xs">
                                        <div className="min-w-0">
                                            <div className="flex items-center gap-2 flex-wrap">
                                                <span className="px-2 py-0.5 rounded bg-slate-900 text-white font-mono text-[10px] font-bold uppercase">
                                                    {log.action}
                                                </span>
                                                <span className="font-bold text-gray-900">{log.staff_name}</span>
                                                {log.staff_role && (
                                                    <span className="text-[10px] font-semibold uppercase text-gray-500">({log.staff_role})</span>
                                                )}
                                            </div>
                                            {log.details && (
                                                <p className="text-gray-600 mt-1">{log.details}</p>
                                            )}
                                        </div>
                                        <span className="text-[11px] text-gray-400 shrink-0 font-medium">
                                            {formatIstTime(log.created_at)}
                                        </span>
                                    </div>
                                ))
                            )}
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}
