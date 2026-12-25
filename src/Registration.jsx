import { useState } from 'react';
import { supabase } from './supabaseClient';

const ipcRenderer = typeof window !== 'undefined' && window.require ? window.require('electron').ipcRenderer : null;

export default function Registration({ onRegistered, onNavigate }) {
    const [mode, setMode] = useState('register'); // 'register' | 'login'
    
    // Register Form State
    const [restaurantName, setRestaurantName] = useState('');
    const [ownerName, setOwnerName] = useState('');
    const [ownerEmail, setOwnerEmail] = useState('');
    const [phone, setPhone] = useState('');
    const [branch, setBranch] = useState('Main Branch');
    const [location, setLocation] = useState('');
    const [password, setPassword] = useState('');
    const [confirmPassword, setConfirmPassword] = useState('');

    // Login Form State
    const [loginIdentifier, setLoginIdentifier] = useState(''); // Email, Restaurant ID or Phone
    const [loginPassword, setLoginPassword] = useState('');

    // UI Status
    const [isLoading, setIsLoading] = useState(false);
    const [errorMsg, setErrorMsg] = useState('');
    const [warningMsg, setWarningMsg] = useState('');
    const [pendingLocalLogin, setPendingLocalLogin] = useState(false);
    const [successData, setSuccessData] = useState(null);

    const handleRegister = async (e) => {
        e.preventDefault();
        setErrorMsg('');

        if (!restaurantName.trim()) return setErrorMsg('Restaurant name is required.');
        if (!ownerName.trim()) return setErrorMsg('Owner name is required.');
        if (!phone.trim() || phone.length < 10) return setErrorMsg('Please enter a valid 10-digit phone number.');
        if (!location.trim()) return setErrorMsg('Location / City is required.');
        if (ownerEmail.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(ownerEmail.trim())) {
            return setErrorMsg('Please enter a valid Owner Email address.');
        }
        if (!password || password.length < (ownerEmail.trim() ? 6 : 4)) {
            return setErrorMsg(ownerEmail.trim() ? 'Password must be at least 6 characters for cloud account.' : 'Password must be at least 4 characters.');
        }
        if (password !== confirmPassword) return setErrorMsg('Passwords do not match.');

        setIsLoading(true);

        // Optional / Recommended Supabase Auth sign-up for owner-scoped RLS
        let authOwnerId = null;
        let authWarning = null;
        if (ownerEmail.trim() && navigator.onLine) {
            try {
                const { data: authData, error: authErr } = await supabase.auth.signUp({
                    email: ownerEmail.trim(),
                    password
                });
                if (authErr && !/already registered/i.test(authErr.message)) {
                    authWarning = `Owner email account was not created/linked: ${authErr.message}. Cloud sync needs owner email login.`;
                    console.warn('Supabase Auth signUp warning:', authErr.message);
                } else {
                    authOwnerId = authData?.user?.id || null;
                    const session = authData?.session;
                    if (session) {
                        if (ipcRenderer?.invoke) await ipcRenderer.invoke('set-supabase-session', session);
                        else if (window.electronAPI?.setSupabaseSession) await window.electronAPI.setSupabaseSession(session);
                    }
                }
            } catch (authEx) {
                authWarning = 'Owner email account was not created/linked (offline or network error). Cloud sync needs owner email login.';
                console.warn('Supabase Auth signUp deferred (offline fallback):', authEx);
            }
        } else if (!ownerEmail.trim()) {
            authWarning = 'No owner email given. This restaurant is local-only until an owner email is linked; cloud sync needs owner email login.';
        } else if (!navigator.onLine) {
            authWarning = 'Offline during registration: owner email account was not created/linked yet. Cloud sync needs owner email login when online.';
        }

        const payload = {
            restaurant_name: restaurantName.trim(),
            owner_name: ownerName.trim(),
            owner_email: ownerEmail.trim() || null,
            owner_id: authOwnerId,
            phone: phone.trim(),
            branch: branch.trim() || 'Main Branch',
            location: location.trim(),
            password: password
        };

        try {
            let result = null;
            if (ipcRenderer && ipcRenderer.invoke) {
                result = await ipcRenderer.invoke('register-restaurant', payload);
            } else if (window.electronAPI && window.electronAPI.registerRestaurant) {
                result = await window.electronAPI.registerRestaurant(payload);
            } else {
                // Direct Browser / Web Client registration with Supabase sync
                const randId = `D360-${(location || 'IND').slice(0, 3).toUpperCase().replace(/[^A-Z]/g, 'POS')}-${Math.floor(1000 + Math.random() * 9000)}`;
                const trialEnd = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
                
                // Save locally
                localStorage.setItem('dine360_is_registered', 'true');
                localStorage.setItem('dine360_restaurant_id', randId);
                localStorage.setItem('dine360_restaurant_name', restaurantName);
                localStorage.setItem('dine360_owner_name', ownerName);
                localStorage.setItem('dine360_phone', phone);
                localStorage.setItem('dine360_branch', branch);
                localStorage.setItem('dine360_location', location);
                localStorage.setItem('dine360_plan_expiry_date', trialEnd);
                localStorage.setItem('dine360_plan_status', 'trial');

                // Sync directly to Supabase cloud with SHA-256 hashed password
                try {
                    const pwBuf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(password)));
                    const pwHash = Array.from(new Uint8Array(pwBuf)).map(b => b.toString(16).padStart(2, '0')).join('');
                    const { error: cloudUpsertError } = await supabase.from('restaurants').upsert({
                        restaurant_id: randId,
                        owner_id: authOwnerId,
                        owner_email: ownerEmail.trim() || null,
                        name: restaurantName,
                        phone: phone,
                        owner_name: ownerName,
                        branch: branch || 'Main Branch',
                        location: location,
                        password_hash: pwHash,
                        plan_status: 'trial',
                        plan_validity_days: 7,
                        trial_start_date: new Date().toISOString(),
                        trial_end_date: trialEnd,
                        plan_expiry_date: trialEnd,
                        is_active: true
                    });
                    if (cloudUpsertError) throw cloudUpsertError;
                    console.log('[Supabase] Browser registration synced to cloud:', randId);
                    result = {
                        success: true,
                        restaurant_id: randId,
                        restaurant_name: restaurantName,
                        plan_validity_days: 7,
                        days_remaining: 7,
                        cloudSynced: true,
                        cloudError: null
                    };
                } catch (sbErr) {
                    console.warn('[Supabase] Browser cloud sync error:', sbErr);
                    result = {
                        success: true,
                        restaurant_id: randId,
                        restaurant_name: restaurantName,
                        plan_validity_days: 7,
                        days_remaining: 7,
                        cloudSynced: false,
                        cloudError: sbErr?.message || 'Cloud row was not created.'
                    };
                }
            }

            if (result && result.success) {
                if (result.restaurant_id) {
                    localStorage.setItem('dine360_is_registered', 'true');
                    localStorage.setItem('dine360_restaurant_id', result.restaurant_id);
                    if (result.restaurant_name) localStorage.setItem('dine360_restaurant_name', result.restaurant_name);
                    localStorage.setItem('dine360_owner_name', ownerName.trim());
                    localStorage.setItem('dine360_branch', branch.trim() || 'Main Branch');
                    localStorage.setItem('dine360_location', location.trim());
                    localStorage.setItem('dine360_phone', phone.trim());
                }
                setSuccessData({
                    ...result,
                    cloudSynced: result.cloudSynced ?? (authWarning ? false : undefined),
                    cloudError: result.cloudError || authWarning || null
                });
            } else {
                setErrorMsg(result?.error || 'Registration failed. Please try again.');
            }
        } catch (err) {
            console.error('Registration Error:', err);
            setErrorMsg('System error during registration. Please try again.');
        } finally {
            setIsLoading(false);
        }
    };

    const handleLogin = async (e) => {
        e.preventDefault();
        setErrorMsg('');
        setWarningMsg('');
        setPendingLocalLogin(false);

        if (!loginIdentifier.trim()) return setErrorMsg('Please enter your Owner Email, Restaurant ID, or Phone number.');
        if (!loginPassword) return setErrorMsg('Please enter your password.');

        setIsLoading(true);

        const identifier = loginIdentifier.trim();
        const isEmail = identifier.includes('@');
        const isPhone = /^\d+$/.test(identifier);
        const payload = {
            restaurant_id: (isPhone || isEmail) ? '' : identifier,
            phone: isPhone ? identifier : '',
            password: loginPassword
        };

        try {
            // 1. If Owner Email is entered and online, authenticate via Supabase Auth (owner-scoped RLS)
            let cloudRecord = null;
            let authVerified = false;
            if (isEmail && navigator.onLine) {
                const { data: authRes, error: authErr } = await supabase.auth.signInWithPassword({
                    email: identifier,
                    password: loginPassword
                });
                if (authErr) {
                    setErrorMsg(authErr.message || 'Invalid email or password.');
                    setIsLoading(false);
                    return;
                }
                authVerified = true;
                if (authRes?.session) {
                    if (ipcRenderer?.invoke) await ipcRenderer.invoke('set-supabase-session', authRes.session);
                    else if (window.electronAPI?.setSupabaseSession) await window.electronAPI.setSupabaseSession(authRes.session);
                }
                if (authRes?.user?.id) {
                    const { data: ownedRows } = await supabase
                        .from('restaurants')
                        .select('*')
                        .eq('owner_id', authRes.user.id)
                        .limit(1);
                    if (ownedRows && ownedRows.length > 0) {
                        cloudRecord = ownedRows[0];
                    }
                }
                if (!cloudRecord) {
                    // Owner row may exist with owner_email set but owner_id null.
                    // Try to claim it (fix-owner-link-2026-12-25.sql). Never
                    // silently fall back to ID/phone lookup after email login:
                    // that leaves RLS owner-only writes failing later.
                    try {
                        const { data: claimed, error: claimErr } = await supabase
                            .rpc('claim_restaurant_by_email', {});
                        if (!claimErr && Array.isArray(claimed) && claimed.length > 0) {
                            cloudRecord = claimed[0];
                        }
                    } catch { /* handled by owner-link error below */ }
                }
                if (!cloudRecord) {
                    try { await supabase.auth.signOut(); } catch { }
                    setErrorMsg('Owner email login worked, but no restaurant is linked to this email yet (owner_id is empty or owner_email does not match). Run supabase/fix-owner-link-2026-12-25.sql in Supabase, set owner_email for your Restaurant ID, then login with owner email again. Local ID/phone login will not enable cloud sync.');
                    setIsLoading(false);
                    return;
                }
            }

            // 2. Query Supabase by Restaurant ID / Phone if not already loaded via Email Auth
            if (!cloudRecord) {
                try {
                    const { data: rows } = await supabase
                        .from('restaurants')
                        .select('*')
                        .or(isPhone ? `phone.eq.${identifier}` : isEmail ? `owner_email.eq.${identifier}` : `restaurant_id.eq.${identifier}`)
                        .limit(1);

                    if (rows && rows.length > 0) {
                        cloudRecord = rows[0];
                    }
                } catch (sbErr) {
                    console.warn('Cloud login lookup skipped (offline fallback):', sbErr);
                }
            }

            if (cloudRecord && !authVerified) {
                // Verify password against SHA-256 hash or plain text fallback
                const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(loginPassword)));
                const shaHex = Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
                const storedHash = String(cloudRecord.password_hash || '');
                const passwordMatches = !storedHash || storedHash === shaHex || storedHash === loginPassword;

                if (!passwordMatches) {
                    setErrorMsg('Incorrect password. Please verify and try again.');
                    setIsLoading(false);
                    return;
                }
            }

            const effectivePayload = cloudRecord
                ? {
                    restaurant_id: cloudRecord.restaurant_id,
                    phone: cloudRecord.phone,
                    password: loginPassword,
                    restaurant_name: cloudRecord.name,
                    owner_name: cloudRecord.owner_name,
                    branch: cloudRecord.branch,
                    location: cloudRecord.location,
                    plan_status: cloudRecord.plan_status,
                    plan_expiry_date: cloudRecord.plan_expiry_date
                }
                : payload;

            let result = null;
            if (ipcRenderer && ipcRenderer.invoke) {
                result = await ipcRenderer.invoke('login-restaurant', effectivePayload);
            } else if (window.electronAPI && window.electronAPI.loginRestaurant) {
                result = await window.electronAPI.loginRestaurant(effectivePayload);
            } else {
                // Browser mode: require matched cloud record if online
                if (!cloudRecord) {
                    setErrorMsg('Restaurant account not found. Please check your Restaurant ID or Phone number.');
                    setIsLoading(false);
                    return;
                }
                localStorage.setItem('dine360_is_registered', 'true');
                localStorage.setItem('dine360_restaurant_id', cloudRecord.restaurant_id);
                localStorage.setItem('dine360_restaurant_name', cloudRecord.name || 'Dine360 POS');
                localStorage.setItem('dine360_owner_name', cloudRecord.owner_name || 'Owner');
                if (cloudRecord.plan_expiry_date) localStorage.setItem('dine360_plan_expiry_date', cloudRecord.plan_expiry_date);
                if (cloudRecord.plan_status) localStorage.setItem('dine360_plan_status', cloudRecord.plan_status);
                result = {
                    success: true,
                    restaurant_id: cloudRecord.restaurant_id,
                    restaurant_name: cloudRecord.name
                };
            }

            if (result && result.success) {
                const resolvedId = result.restaurant_id || effectivePayload.restaurant_id;
                if (resolvedId) {
                    localStorage.setItem('dine360_is_registered', 'true');
                    localStorage.setItem('dine360_restaurant_id', resolvedId);
                }
                if (effectivePayload.restaurant_name) {
                    localStorage.setItem('dine360_restaurant_name', effectivePayload.restaurant_name);
                }
                if (effectivePayload.owner_name) {
                    localStorage.setItem('dine360_owner_name', effectivePayload.owner_name);
                }
                if (effectivePayload.location) {
                    localStorage.setItem('dine360_location', effectivePayload.location);
                }
                if (effectivePayload.branch) {
                    localStorage.setItem('dine360_branch', effectivePayload.branch);
                }
                if (effectivePayload.phone) {
                    localStorage.setItem('dine360_phone', effectivePayload.phone);
                }
                // ID/phone login creates NO Supabase Auth session, so owner-only
                // RLS will block cloud writes/sync. Warn clearly, but still
                // allow local POS use after the user taps Continue.
                let hasAuthSession = authVerified;
                if (!hasAuthSession) {
                    try {
                        const { data: { session } } = await supabase.auth.getSession();
                        hasAuthSession = Boolean(session);
                    } catch { hasAuthSession = false; }
                }
                if (!isEmail && !hasAuthSession) {
                    setWarningMsg('Local login only: Restaurant ID / phone login does not create a cloud session. Billing works on this PC, but cloud sync, inventory cloud save and website menu updates need owner email login. Logout device and login with owner email for cloud sync.');
                    setPendingLocalLogin(true);
                    return;
                }
                if (onRegistered) {
                    onRegistered();
                } else if (onNavigate) {
                    onNavigate('pos');
                }
            } else {
                setErrorMsg(result?.error || 'Invalid credentials. Please verify your Restaurant ID and Password.');
            }
        } catch (err) {
            console.error('Login Error:', err);
            setErrorMsg('System error during login.');
        } finally {
            setIsLoading(false);
        }
    };

    // Registration Success / Generated ID Modal Screen
    if (successData) {
        return (
            <div className="min-h-screen bg-slate-950 flex flex-col items-center justify-center p-4 text-slate-100 font-sans relative overflow-hidden">
                <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_top,_var(--tw-gradient-stops))] from-amber-500/20 via-slate-950 to-slate-950 pointer-events-none" />
                
                <div className="relative z-10 w-full max-w-lg bg-slate-900/90 border border-amber-500/30 rounded-3xl p-8 shadow-2xl backdrop-blur-xl text-center">
                    <div className="w-16 h-16 bg-gradient-to-tr from-emerald-500 to-teal-500 rounded-2xl mx-auto flex items-center justify-center shadow-lg shadow-emerald-500/30 mb-5">
                        <svg className="w-8 h-8 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M5 13l4 4L19 7" />
                        </svg>
                    </div>

                    <h2 className="text-2xl font-extrabold text-white mb-1">Registration Complete!</h2>
                    <p className="text-sm text-slate-400 mb-6">Your 7-Day Free Trial has been activated successfully.</p>

                    <div className="bg-slate-950/80 border border-slate-800 rounded-2xl p-5 mb-6 text-left space-y-3">
                        <div className="flex justify-between items-center pb-2 border-b border-slate-800/80">
                            <span className="text-xs font-semibold text-slate-400 uppercase tracking-wider">Restaurant ID</span>
                            <span className="text-sm font-mono font-bold text-amber-400 bg-amber-950/60 px-2.5 py-1 rounded-lg border border-amber-500/30">
                                {successData.restaurant_id}
                            </span>
                        </div>
                        <div className="flex justify-between items-center pb-2 border-b border-slate-800/80">
                            <span className="text-xs font-semibold text-slate-400 uppercase tracking-wider">Restaurant Name</span>
                            <span className="text-sm font-semibold text-slate-200">{successData.restaurant_name}</span>
                        </div>
                        <div className="flex justify-between items-center pb-2 border-b border-slate-800/80">
                            <span className="text-xs font-semibold text-slate-400 uppercase tracking-wider">Trial Period</span>
                            <span className="text-sm font-bold text-emerald-400">7 Days Full Access</span>
                        </div>
                        <div className="flex justify-between items-center">
                            <span className="text-xs font-semibold text-slate-400 uppercase tracking-wider">Auto-Login</span>
                            <span className="text-xs font-semibold text-teal-300 bg-teal-950/60 px-2 py-0.5 rounded border border-teal-800">
                                Enabled on this Device
                            </span>
                        </div>
                    </div>

                    {successData.cloudSynced === true && (
                        <div className="p-3 bg-emerald-950/50 border border-emerald-500/40 rounded-xl mb-4 text-xs text-emerald-200 text-left">
                            ✅ <strong>Cloud Synced:</strong> Restaurant row created in Supabase. Login with owner email on other terminals for cloud sync.
                        </div>
                    )}
                    {successData.cloudSynced !== true && successData.cloudSynced !== false && (
                        <div className="p-3 bg-amber-950/50 border border-amber-500/40 rounded-xl mb-4 text-xs text-amber-200 text-left">
                            ⚠️ <strong>Cloud Sync Unknown:</strong> Saved locally. {successData.cloudError || 'Login with owner email and check cloud sync before relying on website/owner dashboard.'}
                        </div>
                    )}
                    {successData.cloudSynced === false && (
                        <div className="p-3 bg-rose-950/50 border border-rose-500/40 rounded-xl mb-4 text-xs text-rose-200 text-left">
                            ⚠️ <strong>Cloud Sync Pending:</strong> Saved locally on this PC, but Supabase could not create the cloud row yet ({successData.cloudError || 'Run step6-architecture-security.sql in Supabase first'}).
                        </div>
                    )}

                    <div className="p-3 bg-amber-950/40 border border-amber-500/20 rounded-xl mb-6 text-xs text-amber-300/90 text-left flex items-start gap-2.5">
                        <span className="text-base">💡</span>
                        <span>Please note down your <strong>Restaurant ID</strong> ({successData.restaurant_id}). You can use it to log in on other terminals or the Owner Mobile App.</span>
                    </div>

                    <button
                        onClick={() => {
                            if (onRegistered) {
                                onRegistered();
                            } else if (onNavigate) {
                                onNavigate('pos');
                            }
                        }}
                        className="w-full py-4 bg-gradient-to-r from-amber-500 to-orange-600 hover:from-amber-600 hover:to-orange-700 text-slate-950 font-extrabold rounded-xl text-base transition-all shadow-lg shadow-orange-500/25 flex items-center justify-center gap-2 cursor-pointer uppercase tracking-wider"
                    >
                        <span>Start POS Terminal →</span>
                    </button>
                </div>
            </div>
        );
    }

    return (
        <div className="min-h-screen bg-slate-950 flex flex-col items-center justify-center p-4 text-slate-100 font-sans relative overflow-x-hidden selection:bg-amber-500 selection:text-slate-950">
            {/* Ambient Background Glows */}
            <div className="absolute top-1/4 -left-32 w-96 h-96 bg-amber-500/10 rounded-full blur-3xl pointer-events-none" />
            <div className="absolute bottom-10 -right-32 w-96 h-96 bg-indigo-500/10 rounded-full blur-3xl pointer-events-none" />

            <div className="relative z-10 w-full max-w-4xl bg-slate-900/80 backdrop-blur-xl border border-slate-800/80 rounded-3xl shadow-2xl shadow-black/60 overflow-hidden my-6">
                
                {/* Header Branding */}
                <div className="px-8 pt-8 pb-6 border-b border-slate-800/80 bg-slate-950/40 flex flex-col md:flex-row md:items-center justify-between gap-4">
                    <div className="flex items-center gap-3">
                        <div className="w-12 h-12 bg-gradient-to-tr from-amber-500 to-orange-600 rounded-2xl flex items-center justify-center shadow-lg shadow-orange-500/20">
                            <span className="text-2xl font-black text-slate-950">D</span>
                        </div>
                        <div>
                            <h1 className="text-2xl font-extrabold tracking-tight text-white flex items-center gap-2">
                                Dine360 POS
                                <span className="text-xs bg-amber-500/20 text-amber-400 border border-amber-500/30 px-2 py-0.5 rounded-full font-bold">
                                    v1.0
                                </span>
                            </h1>
                            <p className="text-xs text-slate-400">Next-Gen Restaurant POS & Cloud Intelligence</p>
                        </div>
                    </div>

                    {/* Mode Toggle Tabs */}
                    <div className="flex bg-slate-800/80 p-1 rounded-xl border border-slate-700/60 self-start md:self-auto">
                        <button
                            type="button"
                            onClick={() => { setMode('register'); setErrorMsg(''); }}
                            className={`px-5 py-2 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                                mode === 'register' 
                                    ? 'bg-amber-500 text-slate-950 shadow-md' 
                                    : 'text-slate-400 hover:text-white'
                            }`}
                        >
                            ✨ New Restaurant (7-Day Trial)
                        </button>
                        <button
                            type="button"
                            onClick={() => { setMode('login'); setErrorMsg(''); }}
                            className={`px-5 py-2 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                                mode === 'login' 
                                    ? 'bg-amber-500 text-slate-950 shadow-md' 
                                    : 'text-slate-400 hover:text-white'
                            }`}
                        >
                            🔐 Existing Login
                        </button>
                    </div>
                </div>

                {/* Main Content Grid */}
                <div className="grid grid-cols-1 lg:grid-cols-12">
                    
                    {/* Left Features Showcase */}
                    <div className="lg:col-span-4 p-8 bg-slate-950/60 border-r border-slate-800/60 flex flex-col justify-between space-y-6">
                        <div>
                            <div className="inline-flex items-center gap-1.5 px-3 py-1 bg-emerald-950/60 border border-emerald-800/80 rounded-full text-emerald-400 text-xs font-bold mb-4">
                                <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
                                7-Day Free Trial Included
                            </div>
                            <h2 className="text-lg font-bold text-white mb-2">Get Started in Seconds</h2>
                            <p className="text-xs text-slate-400 leading-relaxed mb-6">
                                Experience ultra-fast billing, kitchen order tickets (KOT), real-time inventory management, and cloud sync.
                            </p>

                            <div className="space-y-3.5">
                                <div className="flex items-start gap-3">
                                    <div className="w-7 h-7 rounded-lg bg-slate-800/80 border border-slate-700 flex items-center justify-center shrink-0 text-amber-400 text-xs">
                                        ⚡
                                    </div>
                                    <div>
                                        <h3 className="text-xs font-bold text-slate-200">Zero Setup Delay</h3>
                                        <p className="text-[11px] text-slate-400">Instant registration with auto-generated Restaurant ID.</p>
                                    </div>
                                </div>

                                <div className="flex items-start gap-3">
                                    <div className="w-7 h-7 rounded-lg bg-slate-800/80 border border-slate-700 flex items-center justify-center shrink-0 text-amber-400 text-xs">
                                        🔄
                                    </div>
                                    <div>
                                        <h3 className="text-xs font-bold text-slate-200">Direct Auto-Login</h3>
                                        <p className="text-[11px] text-slate-400">Login once — subsequent app boots open directly into POS.</p>
                                    </div>
                                </div>

                                <div className="flex items-start gap-3">
                                    <div className="w-7 h-7 rounded-lg bg-slate-800/80 border border-slate-700 flex items-center justify-center shrink-0 text-amber-400 text-xs">
                                        ☁️
                                    </div>
                                    <div>
                                        <h3 className="text-xs font-bold text-slate-200">Cloud & Mobile Ready</h3>
                                        <p className="text-[11px] text-slate-400">PostgreSQL / Supabase architecture for Owner Mobile Dashboard.</p>
                                    </div>
                                </div>
                            </div>
                        </div>

                        <div className="p-3.5 bg-slate-900/80 rounded-xl border border-slate-800 text-[11px] text-slate-400">
                            🔒 <strong>Hardware Binding Protection</strong> ensures database isolation and seamless offline continuity.
                        </div>
                    </div>

                    {/* Right Form Area */}
                    <div className="lg:col-span-8 p-8">
                        {errorMsg && (
                            <div className="mb-6 p-3.5 bg-rose-950/50 border border-rose-800/80 rounded-xl text-xs font-medium text-rose-300 flex items-center gap-2 animate-fade-in">
                                <svg className="w-4 h-4 text-rose-400 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                                </svg>
                                <span>{errorMsg}</span>
                            </div>
                        )}

                        {warningMsg && (
                            <div className="mb-6 p-3.5 bg-amber-950/50 border border-amber-500/40 rounded-xl text-xs font-medium text-amber-200">
                                <p>⚠️ {warningMsg}</p>
                                {pendingLocalLogin && (
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setPendingLocalLogin(false);
                                            if (onRegistered) onRegistered();
                                            else if (onNavigate) onNavigate('pos');
                                        }}
                                        className="mt-3 px-4 py-2 bg-amber-500 hover:bg-amber-600 text-slate-950 font-bold rounded-lg cursor-pointer"
                                    >
                                        Continue to POS (local only) →
                                    </button>
                                )}
                            </div>
                        )}

                        {mode === 'register' ? (
                            <form onSubmit={handleRegister} className="space-y-4">
                                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                    <div>
                                        <label className="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">
                                            Restaurant Name <span className="text-rose-400">*</span>
                                        </label>
                                        <input
                                            type="text"
                                            value={restaurantName}
                                            onChange={(e) => setRestaurantName(e.target.value)}
                                            placeholder="e.g. Royal Spice"
                                            className="w-full px-3.5 py-2.5 bg-slate-800/80 border border-slate-700 rounded-xl text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-amber-500 focus:ring-1 focus:ring-amber-500 transition-all"
                                            required
                                        />
                                    </div>

                                    <div>
                                        <label className="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">
                                            Owner Name <span className="text-rose-400">*</span>
                                        </label>
                                        <input
                                            type="text"
                                            value={ownerName}
                                            onChange={(e) => setOwnerName(e.target.value)}
                                            placeholder="e.g. Ramesh Kumar"
                                            className="w-full px-3.5 py-2.5 bg-slate-800/80 border border-slate-700 rounded-xl text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-amber-500 focus:ring-1 focus:ring-amber-500 transition-all"
                                            required
                                        />
                                    </div>

                                    <div>
                                        <label className="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">
                                            Phone Number <span className="text-rose-400">*</span>
                                        </label>
                                        <input
                                            type="tel"
                                            value={phone}
                                            onChange={(e) => setPhone(e.target.value)}
                                            placeholder="e.g. 9876543210"
                                            className="w-full px-3.5 py-2.5 bg-slate-800/80 border border-slate-700 rounded-xl text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-amber-500 focus:ring-1 focus:ring-amber-500 transition-all"
                                            required
                                        />
                                    </div>

                                    <div>
                                        <label className="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">
                                            Branch / Outlet Name
                                        </label>
                                        <input
                                            type="text"
                                            value={branch}
                                            onChange={(e) => setBranch(e.target.value)}
                                            placeholder="e.g. Jubilee Hills or Main Branch"
                                            className="w-full px-3.5 py-2.5 bg-slate-800/80 border border-slate-700 rounded-xl text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-amber-500 focus:ring-1 focus:ring-amber-500 transition-all"
                                        />
                                    </div>

                                    <div>
                                        <label className="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">
                                            Owner Email (Cloud Auth)
                                        </label>
                                        <input
                                            type="email"
                                            value={ownerEmail}
                                            onChange={(e) => setOwnerEmail(e.target.value)}
                                            placeholder="owner@restaurant.com"
                                            className="w-full px-3.5 py-2.5 bg-slate-800/80 border border-slate-700 rounded-xl text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-amber-500 focus:ring-1 focus:ring-amber-500 transition-all"
                                        />
                                    </div>

                                    <div>
                                        <label className="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">
                                            Location / City / Address <span className="text-rose-400">*</span>
                                        </label>
                                        <input
                                            type="text"
                                            value={location}
                                            onChange={(e) => setLocation(e.target.value)}
                                            placeholder="e.g. Road No 36, Jubilee Hills, Hyderabad"
                                            className="w-full px-3.5 py-2.5 bg-slate-800/80 border border-slate-700 rounded-xl text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-amber-500 focus:ring-1 focus:ring-amber-500 transition-all"
                                            required
                                        />
                                    </div>

                                    <div>
                                        <label className="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">
                                            Create Password <span className="text-rose-400">*</span>
                                        </label>
                                        <input
                                            type="password"
                                            value={password}
                                            onChange={(e) => setPassword(e.target.value)}
                                            placeholder="••••••••"
                                            className="w-full px-3.5 py-2.5 bg-slate-800/80 border border-slate-700 rounded-xl text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-amber-500 focus:ring-1 focus:ring-amber-500 transition-all"
                                            required
                                        />
                                    </div>

                                    <div>
                                        <label className="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">
                                            Confirm Password <span className="text-rose-400">*</span>
                                        </label>
                                        <input
                                            type="password"
                                            value={confirmPassword}
                                            onChange={(e) => setConfirmPassword(e.target.value)}
                                            placeholder="••••••••"
                                            className="w-full px-3.5 py-2.5 bg-slate-800/80 border border-slate-700 rounded-xl text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-amber-500 focus:ring-1 focus:ring-amber-500 transition-all"
                                            required
                                        />
                                    </div>
                                </div>

                                <div className="pt-4">
                                    <button
                                        type="submit"
                                        disabled={isLoading}
                                        className="w-full py-4 bg-gradient-to-r from-amber-500 to-orange-600 hover:from-amber-600 hover:to-orange-700 text-slate-950 font-extrabold rounded-xl text-sm transition-all shadow-lg shadow-orange-500/25 flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed uppercase tracking-wider"
                                    >
                                        {isLoading ? (
                                            <>
                                                <div className="w-4 h-4 border-2 border-slate-950 border-t-transparent rounded-full animate-spin" />
                                                <span>Creating Workspace & Activating 7-Day Trial...</span>
                                            </>
                                        ) : (
                                            <span>Register & Start 7-Day Free Trial →</span>
                                        )}
                                    </button>
                                </div>
                            </form>
                        ) : (
                            <form onSubmit={handleLogin} className="space-y-5 max-w-md mx-auto py-4">
                                <div>
                                    <label className="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">
                                        Owner Email, Restaurant ID, or Phone
                                    </label>
                                    <input
                                        type="text"
                                        value={loginIdentifier}
                                        onChange={(e) => setLoginIdentifier(e.target.value)}
                                        placeholder="e.g. owner@restaurant.com or D360-HYD-8421"
                                        className="w-full px-4 py-3 bg-slate-800/80 border border-slate-700 rounded-xl text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-amber-500 focus:ring-1 focus:ring-amber-500 transition-all font-mono"
                                        required
                                    />
                                </div>

                                <div>
                                    <label className="block text-xs font-semibold uppercase tracking-wider text-slate-300 mb-1.5">
                                        Password
                                    </label>
                                    <input
                                        type="password"
                                        value={loginPassword}
                                        onChange={(e) => setLoginPassword(e.target.value)}
                                        placeholder="••••••••"
                                        className="w-full px-4 py-3 bg-slate-800/80 border border-slate-700 rounded-xl text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-amber-500 focus:ring-1 focus:ring-amber-500 transition-all"
                                        required
                                    />
                                </div>

                                <div className="p-3 bg-slate-950/60 border border-slate-800 rounded-xl text-xs text-slate-400">
                                    💡 Logging in binds this terminal to your cloud account and enables <strong>Persistent Auto-Login</strong>.
                                </div>

                                <button
                                    type="submit"
                                    disabled={isLoading}
                                    className="w-full py-4 bg-gradient-to-r from-amber-500 to-orange-600 hover:from-amber-600 hover:to-orange-700 text-slate-950 font-extrabold rounded-xl text-sm transition-all shadow-lg shadow-orange-500/25 flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed uppercase tracking-wider"
                                >
                                    {isLoading ? (
                                        <>
                                            <div className="w-4 h-4 border-2 border-slate-950 border-t-transparent rounded-full animate-spin" />
                                            <span>Authenticating Terminal...</span>
                                        </>
                                    ) : (
                                        <span>Sign In & Open POS →</span>
                                    )}
                                </button>
                            </form>
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
}