import { useState, useEffect, useCallback } from 'react';
import { getAuthStatus, setupInitialPins, authenticateStaffPin } from '../utils/authService';

export default function PinPad({ onUnlock, restaurantName = 'Dine360 POS', lockReason = '' }) {
  const [checkingSetup, setCheckingSetup] = useState(true);
  const [needsSetup, setNeedsSetup] = useState(false);

  // First-Run Setup Wizard state (Step 1: Manager PIN, Step 2: Cashier PIN)
  const [setupStep, setSetupStep] = useState(1);
  const [managerName, setManagerName] = useState('Owner / Manager');
  const [managerPin, setManagerPin] = useState('');
  const [confirmManagerPin, setConfirmManagerPin] = useState('');
  const [cashierName, setCashierName] = useState('Cashier');
  const [cashierPin, setCashierPin] = useState('');
  const [confirmCashierPin, setConfirmCashierPin] = useState('');
  const [setupError, setSetupError] = useState('');
  const [isSavingSetup, setIsSavingSetup] = useState(false);

  // Normal PIN Pad state
  const [pin, setPin] = useState('');
  const [errorMsg, setErrorMsg] = useState(lockReason || '');
  const [isShaking, setIsShaking] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [lockedUntil, setLockedUntil] = useState(0);
  const [lockSecondsLeft, setLockSecondsLeft] = useState(0);

  const loadStatus = useCallback(async () => {
    setCheckingSetup(true);
    try {
      const status = await getAuthStatus();
      setNeedsSetup(!status.hasUsers);
      if (status.lockedUntil && status.lockedUntil > Date.now()) {
        setLockedUntil(status.lockedUntil);
      }
    } catch (err) {
      console.error('Error loading auth status:', err);
    } finally {
      setCheckingSetup(false);
    }
  }, []);

  useEffect(() => {
    loadStatus();
  }, [loadStatus]);

  useEffect(() => {
    if (lockReason) {
      setErrorMsg(lockReason);
    }
  }, [lockReason]);

  // Countdown timer during 30s wrong-PIN lockout
  useEffect(() => {
    if (!lockedUntil || lockedUntil <= Date.now()) {
      setLockSecondsLeft(0);
      return;
    }
    const tick = () => {
      const diff = Math.ceil((lockedUntil - Date.now()) / 1000);
      if (diff <= 0) {
        setLockedUntil(0);
        setLockSecondsLeft(0);
        setErrorMsg('');
      } else {
        setLockSecondsLeft(diff);
      }
    };
    tick();
    const id = setInterval(tick, 500);
    return () => clearInterval(id);
  }, [lockedUntil]);

  const handleNextSetupStep = (e) => {
    e.preventDefault();
    setSetupError('');
    if (!managerName.trim()) {
      setSetupError('Please enter Owner / Manager name.');
      return;
    }
    if (!/^\d{4}$/.test(managerPin)) {
      setSetupError('Manager PIN must be exactly 4 digits.');
      return;
    }
    if (managerPin !== confirmManagerPin) {
      setSetupError('Manager PIN and Confirm PIN do not match.');
      return;
    }
    setSetupStep(2);
  };

  const handleCompleteSetup = async (e) => {
    e.preventDefault();
    setSetupError('');
    if (!cashierName.trim()) {
      setSetupError('Please enter Cashier name.');
      return;
    }
    if (!/^\d{4}$/.test(cashierPin)) {
      setSetupError('Cashier PIN must be exactly 4 digits.');
      return;
    }
    if (cashierPin !== confirmCashierPin) {
      setSetupError('Cashier PIN and Confirm PIN do not match.');
      return;
    }
    if (cashierPin === managerPin) {
      setSetupError('Cashier PIN must be different from Manager PIN.');
      return;
    }

    setIsSavingSetup(true);
    try {
      const res = await setupInitialPins({
        managerName: managerName.trim(),
        managerPin,
        cashierName: cashierName.trim(),
        cashierPin
      });
      if (res && res.success) {
        setNeedsSetup(false);
        setPin('');
        setErrorMsg('PINs saved! Enter your PIN to unlock.');
      } else {
        setSetupError(res?.error || 'Could not save PINs.');
      }
    } catch (err) {
      setSetupError(err.message || 'Setup failed.');
    } finally {
      setIsSavingSetup(false);
    }
  };

  const handleAuth = useCallback(async (enteredPin) => {
    setIsLoading(true);
    setErrorMsg('');

    try {
      const response = await authenticateStaffPin(enteredPin);

      if (response && response.success && response.user) {
        setPin('');
        setLockedUntil(0);
        onUnlock(response.user);
        return;
      }

      if (response?.needsSetup) {
        setNeedsSetup(true);
        setPin('');
        return;
      }

      if (response?.lockedUntil && response.lockedUntil > Date.now()) {
        setLockedUntil(response.lockedUntil);
      }

      setIsShaking(true);
      setErrorMsg(response?.message || 'Invalid PIN');
      setTimeout(() => {
        setPin('');
        setIsShaking(false);
      }, 400);
    } catch (err) {
      console.error('Auth error:', err);
      setIsShaking(true);
      setErrorMsg('Authentication failed');
      setTimeout(() => {
        setPin('');
        setIsShaking(false);
      }, 400);
    } finally {
      setIsLoading(false);
    }
  }, [onUnlock]);

  const handleKeyPress = useCallback((num) => {
    if (needsSetup || checkingSetup || isLoading || pin.length >= 4) return;
    if (lockedUntil > Date.now()) {
      setErrorMsg(`Locked. Wait ${Math.ceil((lockedUntil - Date.now()) / 1000)}s`);
      return;
    }
    const newPin = pin + num;
    setPin(newPin);
    if (newPin.length === 4) {
      handleAuth(newPin);
    }
  }, [needsSetup, checkingSetup, pin, isLoading, handleAuth, lockedUntil]);

  const handleDelete = useCallback(() => {
    if (needsSetup || isLoading) return;
    setErrorMsg('');
    setPin((prev) => prev.slice(0, -1));
  }, [needsSetup, isLoading]);

  const handleClear = useCallback(() => {
    if (needsSetup || isLoading) return;
    setErrorMsg('');
    setPin('');
  }, [needsSetup, isLoading]);

  useEffect(() => {
    if (needsSetup || checkingSetup) return;
    const handleKeyDown = (e) => {
      if (/^[0-9]$/.test(e.key)) {
        handleKeyPress(e.key);
      } else if (e.key === 'Backspace') {
        handleDelete();
      } else if (e.key === 'Escape' || e.key === 'c' || e.key === 'C') {
        handleClear();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [needsSetup, checkingSetup, handleKeyPress, handleDelete, handleClear]);

  if (checkingSetup) {
    return (
      <div className="min-h-screen bg-slate-950 flex flex-col items-center justify-center text-slate-100">
        <div className="w-10 h-10 border-4 border-amber-500 border-t-transparent rounded-full animate-spin mb-3" />
        <p className="text-xs text-slate-400">Checking terminal security...</p>
      </div>
    );
  }

  // First-Run PIN Setup Wizard (when no staff PINs exist yet)
  if (needsSetup) {
    return (
      <div className="min-h-screen bg-slate-950 flex flex-col items-center justify-center p-4 text-slate-100 font-sans">
        <div className="w-full max-w-md bg-slate-900/90 border border-slate-800 rounded-3xl p-8 shadow-2xl">
          <div className="text-center mb-6">
            <span className="inline-block px-3 py-1 rounded-full bg-amber-500/15 border border-amber-500/30 text-amber-400 text-[11px] font-bold uppercase tracking-wider mb-3">
              First-Run Security Setup • Step {setupStep} of 2
            </span>
            <h1 className="text-2xl font-bold text-white">{restaurantName}</h1>
            <p className="text-xs text-slate-400 mt-1">
              {setupStep === 1
                ? 'Set the Owner / Manager 4-digit PIN (full access).'
                : 'Now set the Cashier 4-digit PIN (POS billing only).'}
            </p>
          </div>

          {setupError && (
            <div className="mb-4 p-3 rounded-xl bg-rose-950/60 border border-rose-500/40 text-xs font-semibold text-rose-300 text-center">
              {setupError}
            </div>
          )}

          {setupStep === 1 ? (
            <form onSubmit={handleNextSetupStep} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1.5">Owner / Manager Name</label>
                <input
                  type="text"
                  value={managerName}
                  onChange={(e) => setManagerName(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-700 rounded-xl px-4 py-2.5 text-sm text-white focus:outline-none focus:border-amber-500"
                  placeholder="e.g. Ram (Owner)"
                  required
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1.5">Manager 4-Digit PIN</label>
                <input
                  type="password"
                  inputMode="numeric"
                  maxLength={4}
                  value={managerPin}
                  onChange={(e) => setManagerPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
                  className="w-full bg-slate-950 border border-slate-700 rounded-xl px-4 py-2.5 text-sm text-white tracking-widest font-mono focus:outline-none focus:border-amber-500"
                  placeholder="••••"
                  required
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1.5">Confirm Manager PIN</label>
                <input
                  type="password"
                  inputMode="numeric"
                  maxLength={4}
                  value={confirmManagerPin}
                  onChange={(e) => setConfirmManagerPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
                  className="w-full bg-slate-950 border border-slate-700 rounded-xl px-4 py-2.5 text-sm text-white tracking-widest font-mono focus:outline-none focus:border-amber-500"
                  placeholder="••••"
                  required
                />
              </div>
              <button
                type="submit"
                className="w-full py-3 bg-gradient-to-r from-amber-500 to-orange-500 hover:from-amber-600 hover:to-orange-600 text-slate-950 font-black rounded-xl text-sm uppercase tracking-wider transition-all cursor-pointer"
              >
                Next: Setup Cashier PIN →
              </button>
            </form>
          ) : (
            <form onSubmit={handleCompleteSetup} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1.5">Cashier Name</label>
                <input
                  type="text"
                  value={cashierName}
                  onChange={(e) => setCashierName(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-700 rounded-xl px-4 py-2.5 text-sm text-white focus:outline-none focus:border-amber-500"
                  placeholder="e.g. Suresh (Cashier)"
                  required
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1.5">Cashier 4-Digit PIN</label>
                <input
                  type="password"
                  inputMode="numeric"
                  maxLength={4}
                  value={cashierPin}
                  onChange={(e) => setCashierPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
                  className="w-full bg-slate-950 border border-slate-700 rounded-xl px-4 py-2.5 text-sm text-white tracking-widest font-mono focus:outline-none focus:border-amber-500"
                  placeholder="••••"
                  required
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1.5">Confirm Cashier PIN</label>
                <input
                  type="password"
                  inputMode="numeric"
                  maxLength={4}
                  value={confirmCashierPin}
                  onChange={(e) => setConfirmCashierPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
                  className="w-full bg-slate-950 border border-slate-700 rounded-xl px-4 py-2.5 text-sm text-white tracking-widest font-mono focus:outline-none focus:border-amber-500"
                  placeholder="••••"
                  required
                />
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => { setSetupError(''); setSetupStep(1); }}
                  className="px-4 py-3 bg-slate-800 hover:bg-slate-700 text-slate-200 font-bold rounded-xl text-xs cursor-pointer"
                >
                  ← Back
                </button>
                <button
                  type="submit"
                  disabled={isSavingSetup}
                  className="flex-1 py-3 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white font-black rounded-xl text-sm uppercase tracking-wider transition-all cursor-pointer"
                >
                  {isSavingSetup ? 'Saving...' : 'Save PINs & Continue'}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    );
  }

  const isPadLocked = lockSecondsLeft > 0;

  return (
    <div className="min-h-screen bg-slate-950 flex flex-col items-center justify-center p-4 text-slate-100 font-sans select-none">
      {/* Background Glow */}
      <div className="absolute inset-0 bg-gradient-to-br from-indigo-900/20 via-slate-950 to-orange-950/20 pointer-events-none" />

      <div className={`relative z-10 w-full max-w-md bg-slate-900/80 backdrop-blur-xl border border-slate-800 rounded-3xl p-8 shadow-2xl shadow-indigo-950/50 text-center ${isShaking ? 'animate-shake' : ''}`}>

        {/* Header */}
        <div className="mb-6">
          <div className="w-16 h-16 bg-gradient-to-tr from-amber-500 to-orange-600 rounded-2xl mx-auto flex items-center justify-center shadow-lg shadow-orange-500/20 mb-4">
            <svg className="w-8 h-8 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
            </svg>
          </div>
          <h1 className="text-2xl font-bold tracking-wide text-white">{restaurantName}</h1>
          <p className="text-sm text-slate-400 mt-1">Enter Staff PIN to Unlock Terminal</p>
        </div>

        {/* 4 Digit Indicators */}
        <div className="flex justify-center items-center gap-4 mb-6">
          {[0, 1, 2, 3].map((index) => {
            const isFilled = index < pin.length;
            return (
              <div
                key={index}
                className={`w-5 h-5 rounded-full border-2 transition-all duration-200 ${
                  isFilled
                    ? 'bg-amber-500 border-amber-400 scale-110 shadow-lg shadow-amber-500/50'
                    : 'bg-slate-800/80 border-slate-700'
                }`}
              />
            );
          })}
        </div>

        {/* Status / Error Message */}
        <div className="h-6 mb-4 flex items-center justify-center">
          {isPadLocked ? (
            <p className="text-xs font-semibold text-rose-400">
              Too many wrong PINs. Try again in {lockSecondsLeft}s
            </p>
          ) : errorMsg ? (
            <p className={`text-xs font-semibold ${errorMsg.startsWith('PINs saved') ? 'text-emerald-400' : 'text-rose-400'}`}>
              {errorMsg}
            </p>
          ) : isLoading ? (
            <p className="text-xs font-semibold text-amber-400 animate-pulse">Authenticating...</p>
          ) : (
            <p className="text-xs text-slate-500">Use the PIN given by your manager. Do not share it.</p>
          )}
        </div>

        {/* Touch Keypad Grid (3x4) */}
        <div className="grid grid-cols-3 gap-3 max-w-xs mx-auto">
          {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((num) => (
            <button
              key={num}
              type="button"
              disabled={isPadLocked}
              onClick={() => handleKeyPress(num)}
              className="h-16 rounded-2xl bg-slate-800/70 hover:bg-slate-700/80 active:bg-amber-500 active:text-slate-950 disabled:opacity-40 disabled:cursor-not-allowed text-2xl font-semibold text-slate-100 transition-all duration-150 border border-slate-700/50 shadow-md flex items-center justify-center cursor-pointer"
            >
              {num}
            </button>
          ))}

          {/* Clear Button */}
          <button
            type="button"
            disabled={isPadLocked}
            onClick={handleClear}
            className="h-16 rounded-2xl bg-slate-800/40 hover:bg-rose-950/40 active:bg-rose-900/60 disabled:opacity-40 text-xs font-bold tracking-wider text-rose-400 uppercase transition-all duration-150 border border-slate-800 flex items-center justify-center cursor-pointer"
          >
            Clear
          </button>

          {/* 0 Button */}
          <button
            type="button"
            disabled={isPadLocked}
            onClick={() => handleKeyPress('0')}
            className="h-16 rounded-2xl bg-slate-800/70 hover:bg-slate-700/80 active:bg-amber-500 active:text-slate-950 disabled:opacity-40 disabled:cursor-not-allowed text-2xl font-semibold text-slate-100 transition-all duration-150 border border-slate-700/50 shadow-md flex items-center justify-center cursor-pointer"
          >
            0
          </button>

          {/* Delete Button */}
          <button
            type="button"
            disabled={isPadLocked}
            onClick={handleDelete}
            className="h-16 rounded-2xl bg-slate-800/40 hover:bg-slate-700/50 active:bg-slate-700 disabled:opacity-40 text-slate-300 transition-all duration-150 border border-slate-800 flex items-center justify-center cursor-pointer"
          >
            <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 14l2-2m0 0l2-2m-2 2l-2-2m2 2l2 2M3 12l6.414-6.414a2 2 0 011.414-.586H19a2 2 0 012 2v10a2 2 0 01-2 2H10.828a2 2 0 01-1.414-.586L3 12z" />
            </svg>
          </button>
        </div>

      </div>
    </div>
  );
}
