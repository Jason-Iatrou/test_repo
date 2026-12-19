import { useState } from 'react';
import { AlertTriangle, Check, X } from 'lucide-react';
import type { ApprovalRequestRecord } from '../types';
import {
  assessDiffSafety,
  formatBytes,
  formatShortTime,
  resolveDiffMetadata,
  safeJsonPretty,
} from '../lib/security';
import { DiffViewer } from './DiffViewer';

interface ApprovalPanelProps {
  approvals: ApprovalRequestRecord[];
  onApprove: (approval: ApprovalRequestRecord, note?: string) => Promise<void>;
  onReject: (approval: ApprovalRequestRecord, note?: string) => Promise<void>;
  busyApprovalId: string | null;
}

export function ApprovalPanel({ approvals, onApprove, onReject, busyApprovalId }: ApprovalPanelProps) {
  const [confirmations, setConfirmations] = useState<Record<string, boolean>>({});
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [expandedArgs, setExpandedArgs] = useState<Record<string, boolean>>({});

  const pending = approvals.filter((a) => a.status === 'pending');
  const resolved = approvals.filter((a) => a.status !== 'pending');

  if (approvals.length === 0) {
    return (
      <div className="py-12 text-center border border-dashed border-slate-800 rounded-lg">
        <p className="text-sm text-slate-300">No approval requests recorded for this task.</p>
        <p className="text-xs text-slate-500 mt-1">
          When the agent proposes a file creation or modification in approval mode, the full unified diff will appear
          here.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {pending.map((approval) => {
        const safety = assessDiffSafety(approval);
        const meta = resolveDiffMetadata(approval);
        const isConfirmed = Boolean(confirmations[approval.id]);
        const isBusy = busyApprovalId === approval.id;
        const canApprove = !isBusy && (!safety.requiresExtraConfirmation || isConfirmed);
        const argsOpen = Boolean(expandedArgs[approval.id]);

        return (
          <section
            key={approval.id}
            data-testid={`approval-card-${approval.id}`}
            className="border border-amber-500/40 bg-[#101622] rounded-lg p-5 space-y-4"
          >
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="font-semibold text-amber-300">Pending approval</span>
                  <span className="text-slate-600" aria-hidden="true">
                    ·
                  </span>
                  <span className="font-mono text-slate-200">{approval.tool_name}</span>
                  {approval.target_file && (
                    <>
                      <span className="text-slate-600" aria-hidden="true">
                        ·
                      </span>
                      <span className="font-mono text-sky-300 break-all">{approval.target_file}</span>
                    </>
                  )}
                </div>
                <h3 className="text-base font-semibold text-slate-100 break-words">{approval.intended_action}</h3>
                <p className="text-xs text-slate-400 break-words">
                  {approval.reason}
                  {meta ? (
                    <>
                      {' · '}
                      <span className="font-mono tabular-nums">
                        {formatBytes(meta.beforeBytes)} -&gt; {formatBytes(meta.afterBytes)}
                      </span>
                    </>
                  ) : null}
                  {' · '}
                  <span className={safety.requiresExtraConfirmation ? 'text-amber-300' : 'text-emerald-400'}>
                    {safety.badgeLabel}
                  </span>
                </p>
              </div>

              <span className="text-xs font-mono tabular-nums text-slate-500 whitespace-nowrap shrink-0">
                {formatShortTime(approval.created_at)}
              </span>
            </div>

            {safety.requiresExtraConfirmation && (
              <div
                role="alert"
                className="rounded-md border border-amber-500/50 bg-amber-950/35 px-4 py-3 space-y-2 text-sm text-amber-100"
              >
                <div className="flex items-start gap-2.5">
                  <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
                  <div className="space-y-1 min-w-0">
                    <p className="font-semibold text-amber-200">Incomplete or masked diff ({safety.badgeLabel})</p>
                    <ul className="list-disc list-inside text-xs text-amber-100/90 space-y-0.5">
                      {safety.reasons.map((reason, idx) => (
                        <li key={idx} className="break-words">
                          {reason}
                        </li>
                      ))}
                    </ul>
                  </div>
                </div>

                <label className="flex items-start gap-2.5 pt-2 border-t border-amber-500/30 cursor-pointer text-xs text-amber-50">
                  <input
                    type="checkbox"
                    checked={isConfirmed}
                    onChange={(e) => setConfirmations((prev) => ({ ...prev, [approval.id]: e.target.checked }))}
                    className="mt-0.5 rounded border-amber-500/60 bg-slate-950 text-amber-400 focus:ring-amber-400"
                  />
                  <span>
                    I understand the full unredacted diff cannot be shown above and still want to approve{' '}
                    <code className="font-mono text-amber-200">{approval.tool_name}</code>.
                  </span>
                </label>
              </div>
            )}

            {meta?.commandPreview ? (
              <div
                data-testid={`command-preview-${approval.id}`}
                className="rounded-md border border-slate-700 bg-slate-950/80 p-4 space-y-3 text-xs"
              >
                <div className="space-y-1">
                  <div className="text-slate-400 font-medium">Command &amp; literal arguments (shell: false)</div>
                  <pre className="rounded border border-slate-800 bg-slate-950 px-3 py-2 font-mono text-slate-100 whitespace-pre-wrap break-all">
                    {meta.commandPreview.command}
                  </pre>
                  <pre
                    data-testid={`command-args-${approval.id}`}
                    className="rounded border border-slate-800 bg-slate-950 px-3 py-2 font-mono text-sky-300 whitespace-pre-wrap break-all"
                  >
                    {JSON.stringify(meta.commandPreview.args)}
                  </pre>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <div className="text-slate-400 font-medium">Resolved executable path</div>
                    <pre
                      data-testid={`command-resolved-path-${approval.id}`}
                      className="rounded border border-slate-800 bg-slate-950 px-3 py-2 font-mono text-emerald-300 whitespace-pre-wrap break-all"
                    >
                      {meta.commandPreview.resolvedExecutablePath}
                    </pre>
                  </div>
                  <div className="space-y-1">
                    <div className="text-slate-400 font-medium">Working directory</div>
                    <pre
                      data-testid={`command-cwd-${approval.id}`}
                      className="rounded border border-slate-800 bg-slate-950 px-3 py-2 font-mono text-slate-200 whitespace-pre-wrap break-all"
                    >
                      {meta.commandPreview.cwd}
                    </pre>
                  </div>
                </div>

                {meta.commandPreview.resolvedEntryScriptPath ? (
                  <div className="space-y-1">
                    <div className="text-slate-400 font-medium">Resolved JS entry script (executed with node)</div>
                    <pre
                      data-testid={`command-entry-script-${approval.id}`}
                      className="rounded border border-slate-800 bg-slate-950 px-3 py-2 font-mono text-emerald-200 whitespace-pre-wrap break-all"
                    >
                      {meta.commandPreview.resolvedEntryScriptPath}
                    </pre>
                    {meta.commandPreview.resolvedShimPath ? (
                      <div className="text-[11px] font-mono text-slate-400 break-all">
                        Original Windows shim (not executed): {meta.commandPreview.resolvedShimPath}
                      </div>
                    ) : null}
                  </div>
                ) : null}

                <div className="flex flex-wrap gap-4 font-mono tabular-nums text-slate-400">
                  <span>Timeout: {meta.commandPreview.timeoutMs} ms</span>
                  <span>Output cap: {formatBytes(meta.commandPreview.maxOutputBytes)} / stream</span>
                </div>

                {meta.commandPreview.packageScripts && meta.commandPreview.packageScripts.length > 0 && (
                  <div className="space-y-1.5" data-testid={`command-package-scripts-${approval.id}`}>
                    <div className="text-amber-200 font-medium">Resolved package.json script text</div>
                    <div className="space-y-1.5">
                      {meta.commandPreview.packageScripts.map((ps) => (
                        <div
                          key={`${ps.phase}-${ps.name}`}
                          className="rounded border border-amber-500/30 bg-amber-950/20 px-3 py-2 space-y-0.5"
                        >
                          <div className="font-mono text-amber-300">
                            [{ps.phase}] {ps.name}
                          </div>
                          <pre className="font-mono text-slate-100 whitespace-pre-wrap break-all">{ps.command}</pre>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {meta.commandPreview.packageScriptNote && (
                  <p className="text-amber-200/90 break-words">{meta.commandPreview.packageScriptNote}</p>
                )}

                <div className="space-y-1">
                  <div className="text-slate-400 font-medium">
                    Environment (minimal allowlist, secrets excluded)
                  </div>
                  <pre
                    data-testid={`command-env-${approval.id}`}
                    className="rounded border border-slate-800 bg-slate-950 px-3 py-2 font-mono text-slate-300 whitespace-pre-wrap break-all max-h-48 overflow-y-auto"
                  >
                    {Object.keys(meta.commandPreview.env).length === 0
                      ? '(empty)'
                      : Object.keys(meta.commandPreview.env)
                          .sort()
                          .map((k) => `${k}=${meta.commandPreview!.env[k]}`)
                          .join('\n')}
                  </pre>
                </div>

                <p className="text-amber-200/90">
                  Not an OS-level sandbox. On timeout or cancel, only this process and remaining processes in its
                  process group/tree are signaled. Processes that detach themselves into a separate session or process
                  group (e.g., setsid/detached) cannot be tracked or stopped automatically and may still be running.
                </p>
                <p className="text-slate-400">
                  Command output is treated as untrusted data. No shell interpretation is performed, and background or
                  detached launch flags are not allowed.
                </p>
              </div>
            ) : meta?.fileDiffs && meta.fileDiffs.length > 0 ? (
              <div className="space-y-4" data-testid={`multi-file-diffs-${approval.id}`}>
                <div className="text-xs text-slate-400">
                  Batch changes across <span className="font-mono text-slate-200">{meta.fileDiffs.length}</span> files (rejecting rejects the entire batch)
                </div>
                {meta.fileDiffs.map((fd) => {
                  const fileStatus = fd.redacted && fd.truncated
                    ? 'Redacted and truncated'
                    : fd.redacted
                      ? 'Redacted'
                      : fd.truncated
                        ? 'Truncated'
                        : fd.format === 'unavailable'
                          ? 'Unavailable'
                          : fd.format === 'summary'
                            ? 'Summary only'
                            : fd.isFullDiff
                              ? 'Full diff'
                              : 'Incomplete';
                  const warnFile = !fd.isFullDiff || fd.redacted || fd.truncated || fd.format === 'unavailable';
                  return (
                    <div
                      key={fd.path}
                      data-testid={`file-diff-${fd.path}`}
                      className="rounded-md border border-slate-800 bg-slate-950/60 overflow-hidden"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 border-b border-slate-800 text-xs">
                        <span className="font-mono text-sky-300 break-all">{fd.path}</span>
                        <div className="flex items-center gap-2 font-mono tabular-nums whitespace-nowrap shrink-0">
                          <span className="text-slate-500">
                            {formatBytes(fd.beforeBytes)} -&gt; {formatBytes(fd.afterBytes)}
                          </span>
                          <span className={warnFile ? 'text-amber-300' : 'text-emerald-400'}>
                            {fileStatus}
                          </span>
                        </div>
                      </div>
                      {fd.reason && (
                        <p className="px-3 py-2 text-xs text-amber-200/90 bg-amber-950/25 border-b border-amber-500/20 break-words">
                          {fd.reason}
                        </p>
                      )}
                      <DiffViewer
                        diffText={fd.diffText}
                        emptyMessage="No diff content recorded for this file."
                      />
                    </div>
                  );
                })}
              </div>
            ) : (
              <DiffViewer
                diffText={approval.proposed_changes}
                emptyMessage="No proposed diff content was recorded for this approval request."
              />
            )}

            <div className="space-y-2">
              <button
                type="button"
                aria-expanded={argsOpen}
                onClick={() => setExpandedArgs((prev) => ({ ...prev, [approval.id]: !argsOpen }))}
                className="text-xs text-slate-400 hover:text-slate-200 underline underline-offset-4 whitespace-nowrap shrink-0"
              >
                {argsOpen ? 'Hide redacted tool arguments' : 'Show redacted tool arguments'}
              </button>
              {argsOpen && (
                <pre className="rounded-md border border-slate-800 bg-slate-950 p-3 text-xs font-mono text-slate-300 overflow-x-auto whitespace-pre-wrap break-words max-h-60 overflow-y-auto">
                  {safeJsonPretty(approval.tool_arguments)}
                </pre>
              )}
            </div>

            <div className="flex flex-col sm:flex-row sm:items-end gap-3 pt-2 border-t border-slate-800">
              <div className="flex-1 min-w-0">
                <label htmlFor={`approval-note-${approval.id}`} className="block text-xs text-slate-400 mb-1">
                  Operator note (optional)
                </label>
                <input
                  id={`approval-note-${approval.id}`}
                  type="text"
                  value={notes[approval.id] ?? ''}
                  onChange={(e) => setNotes((prev) => ({ ...prev, [approval.id]: e.target.value }))}
                  placeholder="Reason for approval or rejection"
                  className="w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-sky-500 focus:outline-none"
                />
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => onReject(approval, notes[approval.id]?.trim() || undefined)}
                  className="inline-flex items-center gap-1.5 rounded-md border border-rose-500/40 bg-rose-950/35 hover:bg-rose-900/50 disabled:opacity-50 text-rose-200 text-sm font-medium px-4 py-2 transition-colors whitespace-nowrap shrink-0"
                >
                  <X className="w-4 h-4" aria-hidden="true" />
                  Reject
                </button>
                <button
                  type="button"
                  disabled={!canApprove}
                  onClick={() => onApprove(approval, notes[approval.id]?.trim() || undefined)}
                  className="inline-flex items-center gap-1.5 rounded-md bg-emerald-500 hover:bg-emerald-400 disabled:bg-slate-800 disabled:text-slate-500 text-slate-950 text-sm font-semibold px-4 py-2 transition-colors whitespace-nowrap shrink-0"
                >
                  <Check className="w-4 h-4" aria-hidden="true" />
                  {isBusy ? 'Saving...' : 'Approve'}
                </button>
              </div>
            </div>
          </section>
        );
      })}

      {resolved.length > 0 && (
        <div className="space-y-3">
          <h4 className="text-xs font-semibold text-slate-400">Previous approvals</h4>
          <div className="divide-y divide-slate-800 border border-slate-800 rounded-lg bg-[#0e141f]">
            {resolved.map((approval) => {
              const safety = assessDiffSafety(approval);
              const statusColor =
                approval.status === 'approved'
                  ? 'text-emerald-400'
                  : approval.status === 'rejected'
                    ? 'text-rose-400'
                    : 'text-slate-400';

              return (
                <details key={approval.id} className="group">
                  <summary className="px-4 py-3 flex flex-wrap items-center justify-between gap-2 cursor-pointer hover:bg-slate-900/60 text-sm">
                    <div className="flex flex-wrap items-center gap-2 min-w-0">
                      <span className={`font-medium capitalize ${statusColor}`}>{approval.status}</span>
                      <span className="text-slate-600" aria-hidden="true">
                        ·
                      </span>
                      <span className="font-mono text-xs text-slate-200">{approval.tool_name}</span>
                      {approval.target_file && (
                        <>
                          <span className="text-slate-600" aria-hidden="true">
                            ·
                          </span>
                          <span className="font-mono text-xs text-slate-400 truncate max-w-xs">
                            {approval.target_file}
                          </span>
                        </>
                      )}
                      {safety.requiresExtraConfirmation && (
                        <>
                          <span className="text-slate-600" aria-hidden="true">
                            ·
                          </span>
                          <span className="text-xs text-amber-300">{safety.badgeLabel}</span>
                        </>
                      )}
                    </div>
                    <span className="text-xs font-mono tabular-nums text-slate-500">
                      {formatShortTime(approval.decided_at ?? approval.created_at)}
                    </span>
                  </summary>
                  <div className="px-4 pb-4 space-y-3 border-t border-slate-800/70 pt-3">
                    <p className="text-xs text-slate-300 break-words">{approval.intended_action}</p>
                    {approval.decision_note && (
                      <p className="text-xs text-slate-400 break-words">Note: {approval.decision_note}</p>
                    )}
                    <DiffViewer diffText={approval.proposed_changes} />
                  </div>
                </details>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
