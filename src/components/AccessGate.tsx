import { useState, type FormEvent } from 'react';
import { Lock, ShieldCheck, Table2 } from 'lucide-react';
import type { BootstrapMode } from '../types';
import { loginWithPassword, setupInitialPassword } from '../utils/apiClient';

interface AccessGateProps {
  bootstrapMode: BootstrapMode;
  onAuthenticated: () => void;
}

export function AccessGate({ bootstrapMode, onAuthenticated }: AccessGateProps) {
  const isSetup = bootstrapMode === 'needs-setup';
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);

    if (isSetup) {
      if (password.trim().length < 8) {
        setError('Choose an access password of at least 8 characters.');
        return;
      }
      if (password !== confirmPassword) {
        setError('Passwords do not match.');
        return;
      }
    } else if (!password) {
      setError('Enter your access password.');
      return;
    }

    setSubmitting(true);
    try {
      if (isSetup) {
        await setupInitialPassword(password);
      } else {
        await loginWithPassword(password);
      }
      setPassword('');
      setConfirmPassword('');
      onAuthenticated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to verify access.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen w-full bg-[#f8f9fa] flex flex-col items-center justify-center px-6 py-12">
      <div className="w-full max-w-[440px]">
        <div className="flex items-center gap-3 mb-8 justify-center">
          <div className="w-9 h-9 rounded-lg bg-[#188038] flex items-center justify-center text-white shrink-0">
            <Table2 className="w-5 h-5" aria-hidden="true" />
          </div>
          <span className="text-[17px] leading-snug font-semibold tracking-tight text-slate-900 text-center sm:text-left">
            Blink Signs Bidding Project Analysis Database
          </span>
        </div>

        <div className="bg-white border border-[#e2e5e9] rounded-xl p-8">
          <div className="flex items-center gap-2.5 mb-2">
            {isSetup ? (
              <ShieldCheck className="w-5 h-5 text-[#188038] shrink-0" aria-hidden="true" />
            ) : (
              <Lock className="w-5 h-5 text-slate-700 shrink-0" aria-hidden="true" />
            )}
            <h1 className="text-lg font-semibold text-slate-900">
              {isSetup ? 'Set Access Password' : 'Authorized Access Required'}
            </h1>
          </div>

          <p className="text-sm text-slate-600 leading-relaxed mb-6">
            {isSetup
              ? 'Create a password to protect access to your private Zoho Analytics view and connection settings. For persistent enforcement across restarts, set APP_ACCESS_PASSWORD in Settings > Secrets.'
              : 'Enter the application access password to view live Zoho Analytics data and manage server-side credentials.'}
          </p>

          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label
                htmlFor="access-password"
                className="block text-xs font-medium text-slate-700 mb-1.5"
              >
                {isSetup ? 'New access password' : 'Access password'}
              </label>
              <input
                id="access-password"
                type="password"
                autoComplete={isSetup ? 'new-password' : 'current-password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={isSetup ? 'Minimum 8 characters' : 'Enter password'}
                className="w-full h-10 px-3 text-sm bg-white border border-[#d0d7de] rounded-md text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-[#1a73e8] focus:ring-2 focus:ring-[#1a73e8]/15 transition-colors"
                autoFocus
              />
            </div>

            {isSetup && (
              <div>
                <label
                  htmlFor="confirm-password"
                  className="block text-xs font-medium text-slate-700 mb-1.5"
                >
                  Confirm password
                </label>
                <input
                  id="confirm-password"
                  type="password"
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="Re-enter password"
                  className="w-full h-10 px-3 text-sm bg-white border border-[#d0d7de] rounded-md text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-[#1a73e8] focus:ring-2 focus:ring-[#1a73e8]/15 transition-colors"
                />
              </div>
            )}

            {error && (
              <p role="alert" className="text-xs text-[#c5221f] bg-[#fce8e6] border border-[#f6aea9] rounded-md px-3 py-2">
                {error}
              </p>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="w-full h-10 bg-[#188038] hover:bg-[#137333] disabled:opacity-60 text-white text-sm font-medium rounded-md transition-colors whitespace-nowrap"
            >
              {submitting
                ? isSetup
                  ? 'Saving password...'
                  : 'Verifying...'
                : isSetup
                  ? 'Lock & Continue'
                  : 'Unlock Live Sheet'}
            </button>
          </form>
        </div>

        <p className="mt-5 text-center text-xs text-slate-500">
          Read-only integration · Credentials remain strictly on the server
        </p>
      </div>
    </div>
  );
}
