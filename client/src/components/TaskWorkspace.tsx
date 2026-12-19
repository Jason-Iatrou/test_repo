import { useEffect, useState, type FormEvent } from 'react';
import { ChevronDown, ChevronRight, Play, RotateCcw, Square } from 'lucide-react';
import type {
  AgentLogRecord,
  AgentTaskRecord,
  ApprovalRequestRecord,
  FileModificationRecord,
  MessageRecord,
  PermissionMode,
  PlanBundle,
  ReconciliationEntry,
  ReconciliationResponse,
  SessionRecord,
  StreamConnectionMode,
  TaskEventEnvelope,
  TaskLimitsInput,
  TaskStateTransitionRecord,
  TokenUsageSummary,
  ToolExecutionRecord,
} from '../types';
import { formatShortTime, formatTokenCount, getTaskStateStyle, safeJsonPretty } from '../lib/security';
import { ApprovalPanel } from './ApprovalPanel';
import { ReconciliationPanel } from './ReconciliationPanel';

export type WorkspaceTab = 'plan' | 'tools' | 'approvals' | 'messages' | 'logs';

interface TaskWorkspaceProps {
  session: SessionRecord;
  task: AgentTaskRecord | null;
  plan: PlanBundle | null;
  toolExecutions: ToolExecutionRecord[];
  approvals: ApprovalRequestRecord[];
  messages: MessageRecord[];
  transitions: TaskStateTransitionRecord[];
  fileModifications: FileModificationRecord[];
  logs: AgentLogRecord[];
  reconciliation: ReconciliationResponse | null;
  taskTokenUsage: TokenUsageSummary | null;
  sessionTokenUsage: TokenUsageSummary | null;
  activeTab: WorkspaceTab;
  onChangeTab: (tab: WorkspaceTab) => void;
  onCreateAndStartTask: (input: {
    goal: string;
    permissionMode: PermissionMode;
    limits?: TaskLimitsInput;
  }) => Promise<void>;
  onStartTask: (taskId: string) => Promise<void>;
  onCancelTask: (taskId: string) => Promise<void>;
  onResumeTask: (taskId: string, reconciliations?: ReconciliationEntry[]) => Promise<void>;
  onRefreshReconciliation: (taskId: string) => Promise<void>;
  onApprove: (approval: ApprovalRequestRecord, note?: string) => Promise<void>;
  onReject: (approval: ApprovalRequestRecord, note?: string) => Promise<void>;
  busyAction: string | null;
  busyApprovalId: string | null;
  streamMode?: StreamConnectionMode;
  streamingText?: string;
  streamingPhase?: 'planning' | 'execution' | null;
  streamFallbackNote?: string | null;
  recentStreamEvents?: TaskEventEnvelope[];
}

export function TaskWorkspace({
  session,
  task,
  plan,
  toolExecutions,
  approvals,
  messages,
  transitions,
  fileModifications,
  logs,
  reconciliation,
  taskTokenUsage,
  sessionTokenUsage,
  activeTab,
  onChangeTab,
  onCreateAndStartTask,
  onStartTask,
  onCancelTask,
  onResumeTask,
  onRefreshReconciliation,
  onApprove,
  onReject,
  busyAction,
  busyApprovalId,
  streamMode = 'idle',
  streamingText = '',
  streamingPhase = null,
  streamFallbackNote = null,
  recentStreamEvents = [],
}: TaskWorkspaceProps) {
  const [goal, setGoal] = useState('');
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(
    session.permission_mode ?? 'approval_required'
  );
  const [showLimits, setShowLimits] = useState(false);
  const [composerExpanded, setComposerExpanded] = useState(!task);

  useEffect(() => {
    setPermissionMode(session.permission_mode ?? 'approval_required');
  }, [session.id, session.permission_mode]);

  useEffect(() => {
    setComposerExpanded(!task);
  }, [task?.id]);
  const [maxIterations, setMaxIterations] = useState('');
  const [maxToolCalls, setMaxToolCalls] = useState('');

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!goal.trim()) return;
    const limits: TaskLimitsInput = {};
    const iter = Number(maxIterations);
    const tools = Number(maxToolCalls);
    if (Number.isFinite(iter) && iter >= 1) limits.maxIterations = Math.floor(iter);
    if (Number.isFinite(tools) && tools >= 1) limits.maxToolCalls = Math.floor(tools);
    await onCreateAndStartTask({
      goal: goal.trim(),
      permissionMode,
      limits: Object.keys(limits).length > 0 ? limits : undefined,
    });
    setGoal('');
  }

  const pendingApprovalsCount = approvals.filter((a) => a.status === 'pending').length;
  const errorLogs = logs.filter((l) => l.level === 'error' || l.level === 'warn');

  const tabs: Array<{ id: WorkspaceTab; label: string; count?: number }> = [
    { id: 'plan', label: 'Plan & Overview', count: plan?.items.length },
    { id: 'tools', label: 'Tool Calls', count: toolExecutions.length },
    { id: 'approvals', label: 'Approvals', count: pendingApprovalsCount || approvals.length },
    { id: 'messages', label: 'Messages', count: messages.length },
    { id: 'logs', label: 'Errors & Logs', count: errorLogs.length || logs.length },
  ];

  const stateMeta = task ? getTaskStateStyle(task.state) : null;
  const canStart = task?.state === 'pending';
  const canCancel = Boolean(
    task && ['planning', 'executing', 'verifying', 'debugging', 'awaiting_approval', 'paused_recovery'].includes(task.state)
  );
  const canResume = Boolean(
    task &&
      ['awaiting_approval', 'paused_recovery'].includes(task.state) &&
      (reconciliation?.unknownCount ?? 0) === 0
  );

  const tokens = taskTokenUsage ?? (task
    ? {
        totalTokens: task.tokens_used,
        promptTokens: task.prompt_tokens_used,
        completionTokens: task.completion_tokens_used,
      }
    : null);

  return (
    <div className="space-y-6">
      {task && !composerExpanded ? (
        <div className="flex items-center justify-between gap-3 border border-slate-800/90 bg-[#0e141f] rounded-lg px-4 py-2.5">
          <span className="text-xs text-slate-400">
            Active session:{' '}
            <span className="font-mono text-slate-200">
              {session.provider} / {session.model}
            </span>
          </span>
          <button
            type="button"
            onClick={() => setComposerExpanded(true)}
            className="text-xs font-medium text-sky-400 hover:text-sky-300 whitespace-nowrap shrink-0"
          >
            New task
          </button>
        </div>
      ) : (
      <section className="border border-slate-800 bg-[#0e141f] rounded-lg p-5">
        <form onSubmit={handleSubmit} className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor="task-goal-input" className="text-sm font-semibold text-slate-100">
              Run a new task
            </label>
            <div className="flex items-center gap-3 text-xs text-slate-400">
              <span>{session.provider}</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono text-slate-300">{session.model}</span>
              {task && (
                <button
                  type="button"
                  onClick={() => setComposerExpanded(false)}
                  className="text-slate-400 hover:text-slate-200 underline underline-offset-4 whitespace-nowrap shrink-0"
                >
                  Collapse
                </button>
              )}
            </div>
          </div>

          <textarea
            id="task-goal-input"
            rows={2}
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
            placeholder="Describe the change or inspection task for this workspace..."
            className="w-full rounded-md border border-slate-700 bg-slate-950 px-3.5 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 focus:border-sky-500 focus:outline-none resize-y"
          />

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-3">
              <div className="flex items-center gap-2">
                <label htmlFor="task-permission-select" className="text-xs text-slate-400 whitespace-nowrap">
                  Permission mode
                </label>
                <select
                  id="task-permission-select"
                  value={permissionMode}
                  onChange={(e) => setPermissionMode(e.target.value as PermissionMode)}
                  className="rounded-md border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100 focus:border-sky-500 focus:outline-none"
                >
                  <option value="approval_required">Approval required</option>
                  <option value="read_only">Read only</option>
                  <option value="autonomous_editing">Autonomous editing</option>
                </select>
              </div>

              <button
                type="button"
                aria-expanded={showLimits}
                onClick={() => setShowLimits((v) => !v)}
                className="inline-flex items-center gap-1 text-xs text-slate-400 hover:text-slate-200 whitespace-nowrap shrink-0"
              >
                {showLimits ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                Limits
              </button>
            </div>

            <button
              type="submit"
              disabled={!goal.trim() || busyAction === 'create-task'}
              className="inline-flex items-center gap-1.5 rounded-md bg-sky-500 hover:bg-sky-400 disabled:bg-slate-800 disabled:text-slate-500 text-slate-950 text-sm font-semibold px-4 py-2 transition-colors whitespace-nowrap shrink-0"
            >
              <Play className="w-3.5 h-3.5" aria-hidden="true" />
              {busyAction === 'create-task' ? 'Starting...' : 'Create & start task'}
            </button>
          </div>

          {showLimits && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 border-t border-slate-800">
              <div>
                <label htmlFor="limit-iterations" className="block text-xs text-slate-400 mb-1">
                  Max iterations (optional)
                </label>
                <input
                  id="limit-iterations"
                  type="number"
                  min={1}
                  value={maxIterations}
                  onChange={(e) => setMaxIterations(e.target.value)}
                  placeholder="Default (15)"
                  className="w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs font-mono tabular-nums text-slate-100"
                />
              </div>
              <div>
                <label htmlFor="limit-tool-calls" className="block text-xs text-slate-400 mb-1">
                  Max tool calls (optional)
                </label>
                <input
                  id="limit-tool-calls"
                  type="number"
                  min={1}
                  value={maxToolCalls}
                  onChange={(e) => setMaxToolCalls(e.target.value)}
                  placeholder="Default (40)"
                  className="w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs font-mono tabular-nums text-slate-100"
                />
              </div>
            </div>
          )}
        </form>
      </section>
      )}

      {!task ? (
        <div className="border border-dashed border-slate-800 rounded-lg px-6 py-14 text-center">
          <p className="text-sm text-slate-300">No task selected in this session.</p>
          <p className="text-xs text-slate-500 mt-1">
            Submit a goal above or choose an existing task from the sidebar to inspect its plan, tool calls, diffs, and
            token usage.
          </p>
          {sessionTokenUsage && sessionTokenUsage.totalTokens > 0 && (
            <p className="text-xs font-mono tabular-nums text-slate-400 mt-4">
              Session total: {formatTokenCount(sessionTokenUsage.totalTokens)} tokens (prompt{' '}
              {formatTokenCount(sessionTokenUsage.promptTokens)} · completion{' '}
              {formatTokenCount(sessionTokenUsage.completionTokens)})
            </p>
          )}
        </div>
      ) : (
        <div className="space-y-5">
          <section className="border border-slate-800 bg-[#0e141f] rounded-lg p-5 space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="min-w-0 space-y-1.5 flex-1">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span className={`font-semibold ${stateMeta?.textClass}`}>{stateMeta?.label}</span>
                  <span className="text-slate-600" aria-hidden="true">
                    ·
                  </span>
                  <span className="text-slate-400">{task.permission_mode.replace(/_/g, ' ')}</span>
                  <span className="text-slate-600" aria-hidden="true">
                    ·
                  </span>
                  <span className="font-mono text-slate-300">
                    {task.provider} / {task.model}
                  </span>
                  <span className="text-slate-600" aria-hidden="true">
                    ·
                  </span>
                  <span className="font-mono tabular-nums text-slate-500">
                    {task.iterations_used}/{task.max_iterations} iterations · {task.tool_calls_used}/{task.max_tool_calls} tool calls
                  </span>
                  {streamMode === 'live' && (
                    <>
                      <span className="text-slate-600" aria-hidden="true">
                        ·
                      </span>
                      <span data-testid="stream-status" className="text-emerald-400">
                        Live stream
                      </span>
                    </>
                  )}
                  {streamMode === 'polling_fallback' && (
                    <>
                      <span className="text-slate-600" aria-hidden="true">
                        ·
                      </span>
                      <span data-testid="stream-status" className="text-amber-300">
                        Polling fallback
                      </span>
                    </>
                  )}
                </div>
                <h2 className="text-lg font-semibold text-slate-100 whitespace-pre-wrap break-words">{task.goal}</h2>
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                {canStart && (
                  <button
                    type="button"
                    disabled={busyAction === 'start-task'}
                    onClick={() => onStartTask(task.id)}
                    className="inline-flex items-center gap-1.5 rounded-md bg-sky-500 hover:bg-sky-400 disabled:opacity-50 text-slate-950 text-xs font-semibold px-3.5 py-2 whitespace-nowrap shrink-0"
                  >
                    <Play className="w-3.5 h-3.5" aria-hidden="true" />
                    {busyAction === 'start-task' ? 'Starting...' : 'Start'}
                  </button>
                )}
                {canResume && (
                  <button
                    type="button"
                    disabled={busyAction === 'resume-task'}
                    onClick={() => onResumeTask(task.id)}
                    className="inline-flex items-center gap-1.5 rounded-md bg-emerald-500 hover:bg-emerald-400 disabled:opacity-50 text-slate-950 text-xs font-semibold px-3.5 py-2 whitespace-nowrap shrink-0"
                  >
                    <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                    {busyAction === 'resume-task' ? 'Resuming...' : 'Resume'}
                  </button>
                )}
                {canCancel && (
                  <button
                    type="button"
                    disabled={busyAction === 'cancel-task'}
                    onClick={() => onCancelTask(task.id)}
                    className="inline-flex items-center gap-1.5 rounded-md border border-rose-500/40 bg-rose-950/35 hover:bg-rose-900/50 disabled:opacity-50 text-rose-200 text-xs font-medium px-3.5 py-2 whitespace-nowrap shrink-0"
                  >
                    <Square className="w-3.5 h-3.5" aria-hidden="true" />
                    {busyAction === 'cancel-task' ? 'Cancelling...' : 'Cancel'}
                  </button>
                )}
              </div>
            </div>

            {tokens && (
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 pt-3 border-t border-slate-800/80 text-xs">
                <div>
                  <div className="text-slate-500">Task total tokens</div>
                  <div className="font-mono tabular-nums text-sm font-medium text-slate-100 mt-0.5">
                    {formatTokenCount(tokens.totalTokens)}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">Prompt tokens</div>
                  <div className="font-mono tabular-nums text-sm text-slate-200 mt-0.5">
                    {formatTokenCount(tokens.promptTokens)}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">Completion tokens</div>
                  <div className="font-mono tabular-nums text-sm text-slate-200 mt-0.5">
                    {formatTokenCount(tokens.completionTokens)}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">Session total tokens</div>
                  <div className="font-mono tabular-nums text-sm text-slate-200 mt-0.5">
                    {formatTokenCount(sessionTokenUsage?.totalTokens ?? 0)}
                  </div>
                </div>
              </div>
            )}

            {task.last_error && (
              <div
                role="alert"
                className="rounded-md border border-rose-500/40 bg-rose-950/30 px-4 py-3 text-xs text-rose-200 whitespace-pre-wrap break-words"
              >
                <span className="font-semibold text-rose-300 block mb-1">Last error</span>
                {task.last_error}
              </div>
            )}

            {task.completion_summary && (
              <div className="rounded-md border border-emerald-500/30 bg-emerald-950/20 px-4 py-3 text-sm text-slate-200 whitespace-pre-wrap break-words">
                <span className="text-xs font-semibold text-emerald-400 block mb-1">Completion summary</span>
                {task.completion_summary}
              </div>
            )}

            {(streamingText || streamFallbackNote) && (
              <div
                data-testid="live-stream-panel"
                className="rounded-md border border-sky-500/30 bg-slate-950/80 px-4 py-3 space-y-2"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-semibold text-sky-300">
                    {streamingPhase === 'planning'
                      ? 'Streaming plan response'
                      : 'Streaming assistant response'}
                  </span>
                  {streamFallbackNote && (
                    <span className="text-amber-300 whitespace-pre-wrap break-words">
                      {streamFallbackNote}
                    </span>
                  )}
                </div>
                {streamingText && (
                  <pre
                    data-testid="streaming-model-text"
                    className="text-sm font-sans text-slate-200 whitespace-pre-wrap break-words leading-relaxed max-h-72 overflow-y-auto"
                  >
                    {streamingText}
                  </pre>
                )}
              </div>
            )}
          </section>

          {reconciliation && reconciliation.unknownCount > 0 && (
            <ReconciliationPanel
              diagnostics={reconciliation.diagnostics}
              onResumeWithResolutions={(entries) => onResumeTask(task.id, entries)}
              onRefresh={() => onRefreshReconciliation(task.id)}
              busy={busyAction === 'resume-task' || busyAction === 'reconciliation'}
            />
          )}

          <div className="border-b border-slate-800 flex items-center gap-1 overflow-x-auto" role="tablist" aria-label="Task inspection views">
            {tabs.map((tab) => {
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => onChangeTab(tab.id)}
                  className={`px-3.5 py-2.5 text-sm font-medium border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                    active
                      ? 'border-sky-400 text-sky-300'
                      : 'border-transparent text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {tab.label}
                  {tab.count !== undefined && tab.count > 0 && (
                    <span className="ml-1.5 font-mono tabular-nums text-xs text-slate-500">
                      ({tab.count})
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <div role="tabpanel" className="min-h-[240px]">
            {activeTab === 'plan' && (
              <div className="space-y-6">
                {!plan ? (
                  <div className="py-10 text-center border border-dashed border-slate-800 rounded-lg text-sm text-slate-400">
                    No execution plan recorded yet.
                  </div>
                ) : (
                  <div className="space-y-4">
                    {plan.plan.intended_outcome && (
                      <div className="space-y-1">
                        <h3 className="text-xs font-semibold text-slate-400">Intended outcome</h3>
                        <p className="text-sm text-slate-200 whitespace-pre-wrap break-words">
                          {plan.plan.intended_outcome}
                        </p>
                      </div>
                    )}

                    <div className="divide-y divide-slate-800 border border-slate-800 rounded-lg bg-[#0e141f]">
                      {plan.items.map((item, idx) => {
                        const itemColor =
                          item.status === 'completed'
                            ? 'text-emerald-400'
                            : item.status === 'failed'
                              ? 'text-rose-400'
                              : item.status === 'in_progress'
                                ? 'text-sky-300'
                                : 'text-slate-400';
                        return (
                          <div key={item.id} className="p-4 space-y-1.5">
                            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                              <span className="font-semibold text-slate-100 text-sm">
                                {idx + 1}. {item.title}
                              </span>
                              <span className={`font-medium capitalize ${itemColor}`}>
                                {item.status.replace(/_/g, ' ')}
                              </span>
                            </div>
                            {item.description && (
                              <p className="text-xs text-slate-300 whitespace-pre-wrap break-words">{item.description}</p>
                            )}
                            {item.acceptance_criteria && (
                              <p className="text-xs text-slate-400 whitespace-pre-wrap break-words">
                                Acceptance criteria: {item.acceptance_criteria}
                              </p>
                            )}
                            {item.completion_evidence && (
                              <p className="text-xs font-mono text-emerald-300/90 whitespace-pre-wrap break-words">
                                Evidence: {item.completion_evidence}
                              </p>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {fileModifications.length > 0 && (
                  <div className="space-y-2">
                    <h3 className="text-xs font-semibold text-slate-400">Modified files</h3>
                    <div className="overflow-x-auto border border-slate-800 rounded-lg bg-[#0e141f]">
                      <table className="w-full text-left text-xs">
                        <thead className="border-b border-slate-800 text-slate-400">
                          <tr>
                            <th className="px-4 py-2 font-medium">Path</th>
                            <th className="px-4 py-2 font-medium">Action</th>
                            <th className="px-4 py-2 font-medium">After SHA-256</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-800/80 font-mono">
                          {fileModifications.map((mod) => (
                            <tr key={mod.id} className="hover:bg-slate-900/50">
                              <td className="px-4 py-2 text-sky-300 break-all">{mod.relative_path}</td>
                              <td className="px-4 py-2 font-sans text-slate-300 capitalize">{mod.action}</td>
                              <td className="px-4 py-2 text-slate-500 truncate max-w-xs">{mod.after_sha256}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {transitions.length > 0 && (
                  <div className="space-y-2">
                    <h3 className="text-xs font-semibold text-slate-400">State transitions</h3>
                    <div className="divide-y divide-slate-800 border border-slate-800 rounded-lg bg-[#0e141f]">
                      {transitions.map((tr) => (
                        <div key={tr.id} className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                          <div className="min-w-0">
                            <span className="font-mono text-slate-400">{tr.from_state}</span>
                            <span className="text-slate-600 mx-1.5">-&gt;</span>
                            <span className="font-mono text-slate-100">{tr.to_state}</span>
                            {tr.reason && (
                              <span className="text-slate-400 ml-2 whitespace-pre-wrap break-words">{tr.reason}</span>
                            )}
                          </div>
                          <span className="font-mono tabular-nums text-slate-500">{formatShortTime(tr.created_at)}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {activeTab === 'tools' && (
              <div className="space-y-3">
                {toolExecutions.length === 0 ? (
                  <div className="py-10 text-center border border-dashed border-slate-800 rounded-lg text-sm text-slate-400">
                    No tool calls executed yet.
                  </div>
                ) : (
                  <div className="divide-y divide-slate-800 border border-slate-800 rounded-lg bg-[#0e141f]">
                    {toolExecutions.map((exec) => {
                      const statusColor =
                        exec.status === 'succeeded'
                          ? 'text-emerald-400'
                          : exec.status === 'failed' || exec.status === 'rejected'
                            ? 'text-rose-400'
                            : exec.status === 'awaiting_approval' || exec.status === 'outcome_unknown'
                              ? 'text-amber-300'
                              : 'text-sky-300';

                      return (
                        <details key={exec.id} className="group">
                          <summary className="px-4 py-3 flex flex-wrap items-center justify-between gap-2 cursor-pointer hover:bg-slate-900/60 text-xs">
                            <div className="flex flex-wrap items-center gap-2 min-w-0">
                              <span className="font-mono font-medium text-slate-100">{exec.tool_name}</span>
                              <span className="text-slate-600" aria-hidden="true">
                                ·
                              </span>
                              <span className={`font-medium ${statusColor}`}>{exec.status.replace(/_/g, ' ')}</span>
                              {exec.output_truncated === 1 && (
                                <>
                                  <span className="text-slate-600" aria-hidden="true">
                                    ·
                                  </span>
                                  <span className="text-amber-300">output truncated</span>
                                </>
                              )}
                            </div>
                            <span className="font-mono tabular-nums text-slate-500 whitespace-nowrap shrink-0">
                              {exec.duration_ms} ms · {formatShortTime(exec.created_at)}
                            </span>
                          </summary>
                          <div className="px-4 pb-4 pt-2 space-y-3 border-t border-slate-800/70">
                            <div>
                              <div className="text-xs text-slate-400 mb-1">Arguments (redacted)</div>
                              <pre className="rounded border border-slate-800 bg-slate-950 p-3 text-xs font-mono text-slate-300 whitespace-pre-wrap break-words max-h-48 overflow-y-auto">
                                {safeJsonPretty(exec.arguments_json)}
                              </pre>
                            </div>
                            {exec.error_message && (
                              <div>
                                <div className="text-xs text-rose-400 mb-1">Error</div>
                                <pre className="rounded border border-rose-500/35 bg-rose-950/30 p-3 text-xs font-mono text-rose-200 whitespace-pre-wrap break-words">
                                  {exec.error_message}
                                </pre>
                              </div>
                            )}
                            {exec.output_text && (
                              <div>
                                <div className="text-xs text-slate-400 mb-1">Output</div>
                                <pre
                                  data-testid="tool-output"
                                  className="rounded border border-slate-800 bg-[#070a10] p-3 text-xs font-mono text-slate-200 whitespace-pre-wrap break-words max-h-80 overflow-y-auto"
                                >
                                  {exec.output_text}
                                </pre>
                              </div>
                            )}
                          </div>
                        </details>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {activeTab === 'approvals' && (
              <ApprovalPanel
                approvals={approvals}
                onApprove={onApprove}
                onReject={onReject}
                busyApprovalId={busyApprovalId}
              />
            )}

            {activeTab === 'messages' && (
              <div className="space-y-3">
                {messages.length === 0 ? (
                  <div className="py-10 text-center border border-dashed border-slate-800 rounded-lg text-sm text-slate-400">
                    No messages recorded in this session yet.
                  </div>
                ) : (
                  messages.map((msg) => (
                    <article
                      key={msg.id}
                      className="border border-slate-800 bg-[#0e141f] rounded-lg p-4 space-y-2"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <div className="flex items-center gap-2">
                          <span className="font-semibold capitalize text-slate-200">{msg.role}</span>
                          {msg.model && (
                            <>
                              <span className="text-slate-600" aria-hidden="true">
                                ·
                              </span>
                              <span className="font-mono text-slate-400">{msg.model}</span>
                            </>
                          )}
                          {msg.tokens > 0 && (
                            <>
                              <span className="text-slate-600" aria-hidden="true">
                                ·
                              </span>
                              <span className="font-mono tabular-nums text-slate-500">
                                {formatTokenCount(msg.tokens)} tokens
                              </span>
                            </>
                          )}
                        </div>
                        <span className="font-mono tabular-nums text-slate-500">{formatShortTime(msg.created_at)}</span>
                      </div>
                      <pre
                        data-testid="model-message-content"
                        className="text-sm font-sans text-slate-200 whitespace-pre-wrap break-words leading-relaxed"
                      >
                        {msg.content}
                      </pre>
                    </article>
                  ))
                )}
              </div>
            )}

            {activeTab === 'logs' && (
              <div className="space-y-3">
                {logs.length === 0 ? (
                  <div className="py-10 text-center border border-dashed border-slate-800 rounded-lg text-sm text-slate-400">
                    No logs recorded for this task.
                  </div>
                ) : (
                  <div className="divide-y divide-slate-800 border border-slate-800 rounded-lg bg-[#0e141f]">
                    {logs.map((log) => {
                      const levelClass =
                        log.level === 'error'
                          ? 'text-rose-400'
                          : log.level === 'warn'
                            ? 'text-amber-300'
                            : 'text-slate-400';
                      return (
                        <div key={log.id} className="px-4 py-3 space-y-1 text-xs">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <span className={`font-semibold uppercase tracking-wide ${levelClass}`}>
                                {log.level}
                              </span>
                              <span className="text-slate-600" aria-hidden="true">
                                ·
                              </span>
                              <span className="font-mono text-slate-300">{log.category}</span>
                            </div>
                            <span className="font-mono tabular-nums text-slate-500">
                              {formatShortTime(log.created_at)}
                            </span>
                          </div>
                          <p className="text-slate-200 whitespace-pre-wrap break-words">{log.message}</p>
                          {log.metadata && (
                            <pre className="text-slate-400 font-mono whitespace-pre-wrap break-words bg-slate-950/70 rounded p-2 border border-slate-800/80 max-h-40 overflow-y-auto">
                              {safeJsonPretty(log.metadata)}
                            </pre>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {recentStreamEvents.length > 0 && (
                  <div className="space-y-2 pt-3 border-t border-slate-800/80">
                    <h3 className="text-xs font-semibold text-slate-400">Recent stream events</h3>
                    <div className="divide-y divide-slate-800 border border-slate-800 rounded-lg bg-[#0e141f]">
                      {recentStreamEvents.slice(-25).reverse().map((ev, idx) => (
                        <div
                          key={ev.id !== undefined ? `ev-${ev.id}` : `live-${idx}-${ev.timestamp}`}
                          className="px-4 py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
                        >
                          <div className="min-w-0 flex flex-wrap items-center gap-2">
                            {ev.id !== undefined && (
                              <span className="font-mono tabular-nums text-slate-500">#{ev.id}</span>
                            )}
                            <span className="font-mono text-sky-300">{ev.type}</span>
                          </div>
                          <span className="font-mono tabular-nums text-slate-500">
                            {formatShortTime(ev.timestamp)}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
