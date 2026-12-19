import { useState, type FormEvent } from 'react';
import { Lock, Plus } from 'lucide-react';
import type {
  AgentTaskRecord,
  PermissionMode,
  ProjectRecord,
  ProviderName,
  SessionRecord,
} from '../types';
import { formatTokenCount, getTaskStateStyle } from '../lib/security';

interface SidebarProps {
  projects: ProjectRecord[];
  sessions: SessionRecord[];
  tasks: AgentTaskRecord[];
  selectedProjectId: string | null;
  selectedSessionId: string | null;
  selectedTaskId: string | null;
  defaultGeminiModel: string;
  onSelectProject: (projectId: string) => void;
  onSelectSession: (sessionId: string) => void;
  onSelectTask: (taskId: string | null) => void;
  onCreateProject: (input: { name: string; rootPath: string }) => Promise<void>;
  onCreateSession: (input: {
    projectId: string;
    title: string;
    provider: ProviderName;
    model: string;
    permissionMode: PermissionMode;
    ollamaEndpoint?: string;
  }) => Promise<void>;
  onLock: () => void;
  pollingAt: string | null;
}

export function Sidebar({
  projects,
  sessions,
  tasks,
  selectedProjectId,
  selectedSessionId,
  selectedTaskId,
  defaultGeminiModel,
  onSelectProject,
  onSelectSession,
  onSelectTask,
  onCreateProject,
  onCreateSession,
  onLock,
  pollingAt,
}: SidebarProps) {
  const [showNewProject, setShowNewProject] = useState(false);
  const [projName, setProjName] = useState('');
  const [projPath, setProjPath] = useState('');
  const [projBusy, setProjBusy] = useState(false);

  const [showNewSession, setShowNewSession] = useState(false);
  const [sessTitle, setSessTitle] = useState('');
  const [sessProvider, setSessProvider] = useState<ProviderName>('gemini');
  const [sessModel, setSessModel] = useState(defaultGeminiModel);
  const [sessMode, setSessMode] = useState<PermissionMode>('approval_required');
  const [sessEndpoint, setSessEndpoint] = useState('');
  const [sessBusy, setSessBusy] = useState(false);

  async function handleProjectSubmit(e: FormEvent) {
    e.preventDefault();
    if (!projName.trim() || !projPath.trim()) return;
    setProjBusy(true);
    try {
      await onCreateProject({ name: projName.trim(), rootPath: projPath.trim() });
      setProjName('');
      setProjPath('');
      setShowNewProject(false);
    } finally {
      setProjBusy(false);
    }
  }

  async function handleSessionSubmit(e: FormEvent) {
    e.preventDefault();
    if (!selectedProjectId || !sessModel.trim()) return;
    setSessBusy(true);
    try {
      await onCreateSession({
        projectId: selectedProjectId,
        title: sessTitle.trim() || 'Agent Session',
        provider: sessProvider,
        model: sessModel.trim(),
        permissionMode: sessMode,
        ollamaEndpoint: sessProvider === 'ollama' && sessEndpoint.trim() ? sessEndpoint.trim() : undefined,
      });
      setSessTitle('');
      setSessEndpoint('');
      setShowNewSession(false);
    } finally {
      setSessBusy(false);
    }
  }

  return (
    <aside className="w-full lg:w-72 lg:h-screen lg:overflow-hidden shrink-0 border-b lg:border-b-0 lg:border-r border-slate-800 bg-[#0c111b] flex flex-col">
      <div className="px-4 py-4 border-b border-slate-800 flex items-center justify-between gap-3">
        <span className="text-base font-semibold tracking-tight text-slate-100 whitespace-nowrap shrink-0">
          OpenCode Studio
        </span>
        <button
          type="button"
          onClick={onLock}
          className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 hover:bg-slate-800 text-xs font-medium text-slate-200 px-2.5 py-1.5 transition-colors whitespace-nowrap shrink-0"
        >
          <Lock className="w-3.5 h-3.5" aria-hidden="true" />
          Lock
        </button>
      </div>

      <div className="flex-1 overflow-y-auto px-4 py-4 space-y-6">
        <section className="space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-xs font-semibold text-slate-300">Projects</h2>
            <button
              type="button"
              onClick={() => setShowNewProject((v) => !v)}
              aria-expanded={showNewProject}
              className="inline-flex items-center gap-1 text-xs text-sky-400 hover:text-sky-300 whitespace-nowrap shrink-0"
            >
              <Plus className="w-3.5 h-3.5" aria-hidden="true" />
              Add project
            </button>
          </div>

          {showNewProject && (
            <form onSubmit={handleProjectSubmit} className="space-y-2 border border-slate-800 rounded-md p-3 bg-slate-950/60">
              <div>
                <label htmlFor="new-proj-name" className="block text-xs text-slate-400 mb-1">
                  Name
                </label>
                <input
                  id="new-proj-name"
                  type="text"
                  required
                  value={projName}
                  onChange={(e) => setProjName(e.target.value)}
                  placeholder="My Repository"
                  className="w-full rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-500"
                />
              </div>
              <div>
                <label htmlFor="new-proj-path" className="block text-xs text-slate-400 mb-1">
                  Authorized root path
                </label>
                <input
                  id="new-proj-path"
                  type="text"
                  required
                  value={projPath}
                  onChange={(e) => setProjPath(e.target.value)}
                  placeholder="/path/to/workspace"
                  className="w-full rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs font-mono text-slate-100 placeholder:text-slate-500"
                />
              </div>
              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setShowNewProject(false)}
                  className="text-xs text-slate-400 hover:text-slate-200 px-2 py-1"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={projBusy}
                  className="rounded bg-sky-500 hover:bg-sky-400 disabled:bg-slate-800 text-slate-950 text-xs font-semibold px-3 py-1 whitespace-nowrap shrink-0"
                >
                  {projBusy ? 'Adding...' : 'Register'}
                </button>
              </div>
            </form>
          )}

          {projects.length === 0 ? (
            <p className="text-xs text-slate-500 py-1">No projects registered yet.</p>
          ) : (
            <div>
              <label htmlFor="project-select" className="sr-only">
                Active project
              </label>
              <select
                id="project-select"
                value={selectedProjectId ?? ''}
                onChange={(e) => onSelectProject(e.target.value)}
                className="w-full rounded-md border border-slate-700 bg-slate-950 px-2.5 py-2 text-sm text-slate-100 focus:border-sky-500 focus:outline-none"
              >
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              {selectedProjectId && (
                <p className="text-xs font-mono text-slate-500 mt-1.5 break-all">
                  {projects.find((p) => p.id === selectedProjectId)?.root_path}
                </p>
              )}
            </div>
          )}
        </section>

        <section className="space-y-2.5 pt-4 border-t border-slate-800/80">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-xs font-semibold text-slate-300">Sessions</h2>
            <button
              type="button"
              disabled={!selectedProjectId}
              onClick={() => {
                setSessModel(sessProvider === 'gemini' ? defaultGeminiModel : '');
                setShowNewSession((v) => !v);
              }}
              aria-expanded={showNewSession}
              className="inline-flex items-center gap-1 text-xs text-sky-400 hover:text-sky-300 disabled:text-slate-600 whitespace-nowrap shrink-0"
            >
              <Plus className="w-3.5 h-3.5" aria-hidden="true" />
              New session
            </button>
          </div>

          {showNewSession && selectedProjectId && (
            <form onSubmit={handleSessionSubmit} className="space-y-2 border border-slate-800 rounded-md p-3 bg-slate-950/60">
              <div>
                <label htmlFor="new-sess-title" className="block text-xs text-slate-400 mb-1">
                  Title
                </label>
                <input
                  id="new-sess-title"
                  type="text"
                  value={sessTitle}
                  onChange={(e) => setSessTitle(e.target.value)}
                  placeholder="Fix login bug"
                  className="w-full rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-500"
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label htmlFor="new-sess-provider" className="block text-xs text-slate-400 mb-1">
                    Provider
                  </label>
                  <select
                    id="new-sess-provider"
                    value={sessProvider}
                    onChange={(e) => {
                      const next = e.target.value as ProviderName;
                      setSessProvider(next);
                      setSessModel(next === 'gemini' ? defaultGeminiModel : '');
                    }}
                    className="w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-xs text-slate-100"
                  >
                    <option value="gemini">Gemini</option>
                    <option value="ollama">Ollama</option>
                  </select>
                </div>
                <div>
                  <label htmlFor="new-sess-mode" className="block text-xs text-slate-400 mb-1">
                    Permission
                  </label>
                  <select
                    id="new-sess-mode"
                    value={sessMode}
                    onChange={(e) => setSessMode(e.target.value as PermissionMode)}
                    className="w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-xs text-slate-100"
                  >
                    <option value="approval_required">Approval required</option>
                    <option value="read_only">Read only</option>
                    <option value="autonomous_editing">Autonomous</option>
                  </select>
                </div>
              </div>
              <div>
                <label htmlFor="new-sess-model" className="block text-xs text-slate-400 mb-1">
                  Model
                </label>
                <input
                  id="new-sess-model"
                  type="text"
                  required
                  value={sessModel}
                  onChange={(e) => setSessModel(e.target.value)}
                  placeholder={sessProvider === 'ollama' ? 'qwen2.5-coder:7b' : defaultGeminiModel}
                  className="w-full rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs font-mono text-slate-100 placeholder:text-slate-500"
                />
              </div>
              {sessProvider === 'ollama' && (
                <div>
                  <label htmlFor="new-sess-endpoint" className="block text-xs text-slate-400 mb-1">
                    Ollama endpoint override (optional)
                  </label>
                  <input
                    id="new-sess-endpoint"
                    type="text"
                    value={sessEndpoint}
                    onChange={(e) => setSessEndpoint(e.target.value)}
                    placeholder="http://localhost:11434"
                    className="w-full rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs font-mono text-slate-100 placeholder:text-slate-500"
                  />
                </div>
              )}
              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setShowNewSession(false)}
                  className="text-xs text-slate-400 hover:text-slate-200 px-2 py-1"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={sessBusy || !sessModel.trim()}
                  className="rounded bg-sky-500 hover:bg-sky-400 disabled:bg-slate-800 text-slate-950 text-xs font-semibold px-3 py-1 whitespace-nowrap shrink-0"
                >
                  {sessBusy ? 'Creating...' : 'Create'}
                </button>
              </div>
            </form>
          )}

          {sessions.length === 0 ? (
            <p className="text-xs text-slate-500 py-1">No sessions for this project.</p>
          ) : (
            <ul className="space-y-1">
              {sessions.map((session) => {
                const active = session.id === selectedSessionId;
                return (
                  <li key={session.id}>
                    <button
                      type="button"
                      onClick={() => onSelectSession(session.id)}
                      className={`w-full text-left rounded-md px-2.5 py-2 transition-colors ${
                        active ? 'bg-slate-800/90 text-slate-100' : 'text-slate-300 hover:bg-slate-900'
                      }`}
                    >
                      <div className="text-sm font-medium truncate">{session.title}</div>
                      <div className="text-xs text-slate-400 flex items-center gap-1.5 mt-0.5 truncate">
                        <span>{session.provider}</span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono truncate">{session.model}</span>
                      </div>
                      {session.tokenUsage && session.tokenUsage.totalTokens > 0 && (
                        <div className="text-xs font-mono tabular-nums text-slate-500 mt-0.5">
                          {formatTokenCount(session.tokenUsage.totalTokens)} tokens
                        </div>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {selectedSessionId && (
          <section className="space-y-2 pt-4 border-t border-slate-800/80">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-xs font-semibold text-slate-300">Tasks</h2>
              <button
                type="button"
                onClick={() => onSelectTask(null)}
                className="text-xs text-sky-400 hover:text-sky-300 whitespace-nowrap shrink-0"
              >
                New task
              </button>
            </div>
            {tasks.length === 0 ? (
              <p className="text-xs text-slate-500 py-1">No tasks in this session yet.</p>
            ) : (
              <ul className="space-y-1">
                {tasks.map((task) => {
                  const active = task.id === selectedTaskId;
                  const meta = getTaskStateStyle(task.state);
                  return (
                    <li key={task.id}>
                      <button
                        type="button"
                        onClick={() => onSelectTask(task.id)}
                        className={`w-full text-left rounded-md px-2.5 py-2 transition-colors ${
                          active ? 'bg-slate-800/90 text-slate-100' : 'text-slate-300 hover:bg-slate-900'
                        }`}
                      >
                        <div className="text-xs font-medium line-clamp-2 break-words">{task.goal}</div>
                        <div className="text-xs mt-1 flex items-center gap-1.5">
                          <span className={meta.textClass}>{meta.label}</span>
                          <span className="text-slate-600" aria-hidden="true">
                            ·
                          </span>
                          <span className="font-mono tabular-nums text-slate-500">
                            {formatTokenCount(task.tokens_used)} tok
                          </span>
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        )}
      </div>

      <div className="px-4 py-3 border-t border-slate-800 text-xs text-slate-500 font-mono tabular-nums">
        Polling every 2s{pollingAt ? ` · Last update ${pollingAt}` : ''}
      </div>
    </aside>
  );
}
