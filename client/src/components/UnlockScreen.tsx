import { useState, type FormEvent } from 'react';
import { KeyRound, Lock, ShieldCheck } from 'lucide-react';

interface UnlockScreenProps {
  onUnlock: (token: string) => Promise<void>;
  errorMessage: string | null;
  submitting: boolean;
}

export function UnlockScreen({ onUnlock, errorMessage, submitting }: UnlockScreenProps) {
  const [tokenInput, setTokenInput] = useState('');

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = tokenInput.trim();
    if (!trimmed) return;
    await onUnlock(trimmed);
  }

  return (
    <div className="min-h-screen bg-[#090d14] text-slate-200 flex items-center justify-center px-6 py-12">
      <main className="w-full max-w-md border border-slate-800 bg-[#0e141f] rounded-lg p-8">
        <div className="flex items-center gap-3 mb-6">
          <div className="w-9 h-9 rounded-md border border-slate-700/80 bg-slate-900 flex items-center justify-center text-sky-400 shrink-0">
            <Lock className="w-4 h-4" aria-hidden="true" />
          </div>
          <div>
            <h1 className="text-xl font-semibold tracking-tight text-slate-100">OpenCode Studio</h1>
            <p className="text-xs text-slate-400">Local coding agent workspace</p>
          </div>
        </div>

        <p className="text-sm leading-relaxed text-slate-300 mb-6">
          Enter the API access token printed by the server at startup or configured in{' '}
          <code className="font-mono text-xs text-sky-300 bg-slate-900 px-1 py-0.5 rounded">
            OPENCODE_API_TOKEN
          </code>.
        </p>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label htmlFor="access-token-input" className="block text-xs font-medium text-slate-300 mb-2">
              Access token
            </label>
            <div className="relative">
              <KeyRound
                className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                aria-hidden="true"
              />
              <input
                id="access-token-input"
                name="accessToken"
                type="password"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                required
                value={tokenInput}
                onChange={(e) => setTokenInput(e.target.value)}
                placeholder="Paste bearer token"
                className="w-full rounded-md border border-slate-700 bg-slate-950 pl-9 pr-3 py-2.5 text-sm font-mono text-slate-100 placeholder:text-slate-500 focus:border-sky-500 focus:outline-none"
              />
            </div>
          </div>

          {errorMessage && (
            <div
              role="alert"
              className="rounded-md border border-rose-500/40 bg-rose-950/35 px-3.5 py-2.5 text-sm text-rose-200 whitespace-pre-wrap break-words"
            >
              {errorMessage}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting || !tokenInput.trim()}
            className="w-full rounded-md bg-sky-500 hover:bg-sky-400 disabled:bg-slate-800 disabled:text-slate-500 text-slate-950 font-semibold text-sm py-2.5 px-4 transition-colors whitespace-nowrap shrink-0"
          >
            {submitting ? 'Verifying token...' : 'Unlock workspace'}
          </button>
        </form>

        <div className="mt-6 pt-5 border-t border-slate-800/90 flex items-start gap-2.5 text-xs text-slate-400 leading-relaxed">
          <ShieldCheck className="w-4 h-4 text-slate-500 shrink-0 mt-0.5" aria-hidden="true" />
          <p>
            The token is kept in memory only and sent exclusively in the Authorization header. It is never stored in
            localStorage, sessionStorage, cookies, or the URL, and refreshing the page locks the workspace.
          </p>
        </div>
      </main>
    </div>
  );
}
