import { useEffect, useState } from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import type { ReconciliationDiagnostic, ReconciliationEntry } from '../types';
import { formatBytes } from '../lib/security';

interface ReconciliationPanelProps {
  diagnostics: ReconciliationDiagnostic[];
  onResumeWithResolutions: (entries: ReconciliationEntry[]) => Promise<void>;
  onRefresh: () => Promise<void>;
  busy: boolean;
}

export function ReconciliationPanel({
  diagnostics,
  onResumeWithResolutions,
  onRefresh,
  busy,
}: ReconciliationPanelProps) {
  const [resolutions, setResolutions] = useState<Record<string, 'succeeded' | 'failed' | ''>>({});
  const [notes, setNotes] = useState<Record<string, string>>({});

  useEffect(() => {
    setResolutions((prev) => {
      const next = { ...prev };
      for (const diag of diagnostics) {
        if (next[diag.operationId] === undefined) {
          if (diag.classification === 'confirmed_success') {
            next[diag.operationId] = 'succeeded';
          } else if (diag.classification === 'confirmed_no_side_effect') {
            next[diag.operationId] = 'failed';
          } else {
            next[diag.operationId] = '';
          }
        }
      }
      return next;
    });
  }, [diagnostics]);

  if (diagnostics.length === 0) return null;

  const allSelected = diagnostics.every((d) => resolutions[d.operationId] === 'succeeded' || resolutions[d.operationId] === 'failed');

  async function handleSubmit() {
    if (!allSelected) return;
    const entries: ReconciliationEntry[] = diagnostics.map((d) => ({
      operationId: d.operationId,
      resolution: resolutions[d.operationId] as 'succeeded' | 'failed',
      note: notes[d.operationId]?.trim() || undefined,
    }));
    await onResumeWithResolutions(entries);
  }

  return (
    <section className="border border-amber-500/45 bg-[#12161f] rounded-lg p-5 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-2.5 min-w-0">
          <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
          <div className="min-w-0">
            <h3 className="text-base font-semibold text-amber-200">
              Recovery reconciliation required ({diagnostics.length})
            </h3>
            <p className="text-xs text-slate-300 mt-1 leading-relaxed">
              The task paused because one or more operations finished with an unknown outcome. Review expected versus
              actual disk state and choose how to record each operation before resuming.
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={onRefresh}
          disabled={busy}
          className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 hover:bg-slate-800 text-xs text-slate-200 px-3 py-1.5 whitespace-nowrap shrink-0"
        >
          <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
          Re-inspect disk
        </button>
      </div>

      <div className="divide-y divide-slate-800 border border-slate-800 rounded-md bg-slate-950/60">
        {diagnostics.map((diag) => {
          const selected = resolutions[diag.operationId] ?? '';
          return (
            <div key={diag.operationId} className="p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex flex-wrap items-center gap-2 min-w-0">
                  <span className="font-mono text-slate-100">{diag.toolName}</span>
                  {diag.targetPath && (
                    <>
                      <span className="text-slate-600" aria-hidden="true">
                        ·
                      </span>
                      <span className="font-mono text-sky-300 break-all">{diag.targetPath}</span>
                    </>
                  )}
                  <span className="text-slate-600" aria-hidden="true">
                    ·
                  </span>
                  <span className="text-amber-300 font-medium">{diag.classification.replace(/_/g, ' ')}</span>
                </div>
                <span className="font-mono text-slate-500 break-all">{diag.operationId}</span>
              </div>

              <p className="text-xs text-slate-300 whitespace-pre-wrap break-words">{diag.explanation}</p>

              {(diag.toolName === 'execute_command' || diag.toolName === 'run_tests' || diag.childPid !== undefined) ? (
                <div
                  data-testid={`command-recovery-${diag.operationId}`}
                  className="rounded border border-amber-500/40 bg-amber-950/25 p-3 space-y-1.5 text-xs"
                >
                  <div className="font-medium text-amber-200">
                    Interrupted command — will NOT be re-run automatically
                  </div>
                  <div className="font-mono tabular-nums text-amber-100">
                    Process PID: {diag.childPid !== null && diag.childPid !== undefined ? diag.childPid : 'unknown'}
                  </div>
                  {diag.commandInfo && (
                    <div className="font-mono text-slate-300 space-y-0.5 break-all">
                      <div>
                        Command: {diag.commandInfo.command} {JSON.stringify(diag.commandInfo.args)}
                      </div>
                      <div>Executable: {diag.commandInfo.resolvedExecutablePath}</div>
                      <div>Working directory: {diag.commandInfo.cwd}</div>
                    </div>
                  )}
                  <p className="text-amber-100/90">
                    The child process (or its descendants) may still be running. Recovered PIDs are never killed
                    automatically — inspect and stop it manually if needed before resolving. Processes that detach
                    themselves into a separate session or process group (e.g., setsid/detached) cannot be tracked or
                    stopped automatically and may still be running even after stopping this PID.
                  </p>
                </div>
              ) : diag.targetDiagnostics && diag.targetDiagnostics.length > 0 ? (
                <div className="space-y-2" data-testid={`multi-file-recovery-${diag.operationId}`}>
                  <div className="text-xs font-medium text-slate-300">
                    Per-file state ({diag.targetDiagnostics.length} files)
                  </div>
                  <div className="divide-y divide-slate-800 rounded border border-slate-800/80 bg-slate-900/50 text-xs font-mono tabular-nums">
                    {diag.targetDiagnostics.map((td) => (
                      <div key={td.targetPath} className="p-3 space-y-1">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-sky-300 break-all">{td.targetPath}</span>
                          <span className="text-amber-300 font-sans">{td.classification.replace(/_/g, ' ')}</span>
                        </div>
                        <div className="text-slate-400 break-all">
                          Before SHA-256: {td.beforeSha256 ?? (td.existedBefore === false ? '(did not exist)' : 'none')}
                        </div>
                        <div className="text-slate-300 break-all">
                          Expected SHA-256: {td.expectedAfterSha256 ?? 'none'}
                        </div>
                        <div className="text-slate-200 break-all">
                          Actual SHA-256: {td.actualState.sha256 ?? td.actualState.inspectionError ?? (td.actualState.exists === false ? '(missing on disk)' : 'none')}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs font-mono tabular-nums">
                  <div className="rounded border border-slate-800/80 bg-slate-900/50 p-3 space-y-1">
                    <div className="text-slate-400 font-sans font-medium">Expected state</div>
                    <div className="text-slate-300">
                      Existed before: {diag.expectedState.existedBefore === null ? 'unknown' : String(diag.expectedState.existedBefore)}
                    </div>
                    <div className="text-slate-300">
                      Size: {diag.expectedState.expectedSizeBytes === null ? 'unknown' : formatBytes(diag.expectedState.expectedSizeBytes)}
                    </div>
                    <div className="text-slate-400 break-all">
                      Before SHA-256: {diag.expectedState.beforeSha256 ?? 'none'}
                    </div>
                    <div className="text-slate-400 break-all">
                      After SHA-256: {diag.expectedState.expectedAfterSha256 ?? 'none'}
                    </div>
                  </div>

                  <div className="rounded border border-slate-800/80 bg-slate-900/50 p-3 space-y-1">
                    <div className="text-slate-400 font-sans font-medium">Actual disk state</div>
                    <div className="text-slate-300">
                      Exists: {diag.actualState.inspected ? String(diag.actualState.exists ?? false) : 'not inspected'}
                    </div>
                    <div className="text-slate-300">
                      Size: {diag.actualState.size === undefined ? '—' : formatBytes(diag.actualState.size)}
                    </div>
                    <div className="text-slate-400 break-all">
                      SHA-256: {diag.actualState.sha256 ?? diag.actualState.inspectionError ?? 'none'}
                    </div>
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label htmlFor={`recon-res-${diag.operationId}`} className="block text-xs text-slate-400 mb-1">
                    Resolution
                  </label>
                  <select
                    id={`recon-res-${diag.operationId}`}
                    value={selected}
                    onChange={(e) =>
                      setResolutions((prev) => ({
                        ...prev,
                        [diag.operationId]: e.target.value as 'succeeded' | 'failed' | '',
                      }))
                    }
                    className="w-full rounded-md border border-slate-700 bg-slate-950 px-2.5 py-2 text-xs text-slate-100 focus:border-sky-500 focus:outline-none"
                  >
                    <option value="">Choose resolution...</option>
                    <option value="succeeded">Mark succeeded (do not re-run)</option>
                    <option value="failed">Mark failed (no applied change)</option>
                  </select>
                </div>

                <div className="sm:col-span-2">
                  <label htmlFor={`recon-note-${diag.operationId}`} className="block text-xs text-slate-400 mb-1">
                    Reconciliation note (optional)
                  </label>
                  <input
                    id={`recon-note-${diag.operationId}`}
                    type="text"
                    value={notes[diag.operationId] ?? ''}
                    onChange={(e) => setNotes((prev) => ({ ...prev, [diag.operationId]: e.target.value }))}
                    placeholder="Verified file contents on disk"
                    className="w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-sky-500 focus:outline-none"
                  />
                </div>
              </div>
            </div>
          );
        })}
      </div>

      <div className="flex justify-end">
        <button
          type="button"
          disabled={!allSelected || busy}
          onClick={handleSubmit}
          className="rounded-md bg-amber-400 hover:bg-amber-300 disabled:bg-slate-800 disabled:text-slate-500 text-slate-950 font-semibold text-sm px-4 py-2 transition-colors whitespace-nowrap shrink-0"
        >
          {busy ? 'Resuming...' : 'Resume with resolutions'}
        </button>
      </div>
    </section>
  );
}
