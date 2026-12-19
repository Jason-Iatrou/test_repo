import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createApiClient, ApiError } from './lib/api';
import { formatShortTime, isTerminalTaskState } from './lib/security';
import { startTaskStreamManager } from './lib/sse';
import { ProviderPanel } from './components/ProviderPanel';
import { Sidebar } from './components/Sidebar';
import { TaskWorkspace, type WorkspaceTab } from './components/TaskWorkspace';
import { UnlockScreen } from './components/UnlockScreen';
import type {
  AgentLogRecord,
  AgentTaskRecord,
  ApprovalRequestRecord,
  FileModificationRecord,
  MessageRecord,
  OllamaConfigResponse,
  PermissionMode,
  PlanBundle,
  ProjectRecord,
  ProviderName,
  ProviderStatusResponse,
  ProviderTestResponse,
  ReconciliationEntry,
  ReconciliationResponse,
  SessionRecord,
  StreamConnectionMode,
  TaskEventEnvelope,
  TaskLimitsInput,
  TaskStateTransitionRecord,
  TokenUsageSummary,
  ToolExecutionRecord,
} from './types';

type MainView = 'workspace' | 'providers';

const POLL_INTERVAL_MS = 2000;

export default function App() {
  // Token lives strictly in React component memory—never localStorage, sessionStorage, cookies, or URLs.
  const [token, setToken] = useState<string | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [unlocking, setUnlocking] = useState(false);

  const [mainView, setMainView] = useState<MainView>('workspace');
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('plan');
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [busyApprovalId, setBusyApprovalId] = useState<string | null>(null);
  const [pollingAt, setPollingAt] = useState<string | null>(null);

  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [sessionTokenUsage, setSessionTokenUsage] = useState<TokenUsageSummary | null>(null);
  const [tasks, setTasks] = useState<AgentTaskRecord[]>([]);
  const [messages, setMessages] = useState<MessageRecord[]>([]);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);

  const [activeTask, setActiveTask] = useState<AgentTaskRecord | null>(null);
  const [activePlan, setActivePlan] = useState<PlanBundle | null>(null);
  const [toolExecutions, setToolExecutions] = useState<ToolExecutionRecord[]>([]);
  const [approvals, setApprovals] = useState<ApprovalRequestRecord[]>([]);
  const [transitions, setTransitions] = useState<TaskStateTransitionRecord[]>([]);
  const [fileModifications, setFileModifications] = useState<FileModificationRecord[]>([]);
  const [logs, setLogs] = useState<AgentLogRecord[]>([]);
  const [reconciliation, setReconciliation] = useState<ReconciliationResponse | null>(null);
  const [taskTokenUsage, setTaskTokenUsage] = useState<TokenUsageSummary | null>(null);

  const [providerStatus, setProviderStatus] = useState<ProviderStatusResponse | null>(null);
  const [ollamaConfig, setOllamaConfig] = useState<OllamaConfigResponse | null>(null);
  const [geminiModels, setGeminiModels] = useState<string[]>([]);
  const [ollamaModels, setOllamaModels] = useState<string[]>([]);
  const [geminiModelsError, setGeminiModelsError] = useState<string | null>(null);
  const [ollamaModelsError, setOllamaModelsError] = useState<string | null>(null);
  const [geminiTestResult, setGeminiTestResult] = useState<ProviderTestResponse | null>(null);
  const [ollamaTestResult, setOllamaTestResult] = useState<ProviderTestResponse | null>(null);

  const [streamMode, setStreamMode] = useState<StreamConnectionMode>('idle');
  const [streamingText, setStreamingText] = useState('');
  const [streamingPhase, setStreamingPhase] = useState<'planning' | 'execution' | null>(null);
  const [streamFallbackNote, setStreamFallbackNote] = useState<string | null>(null);
  const [recentStreamEvents, setRecentStreamEvents] = useState<TaskEventEnvelope[]>([]);

  const pollInFlightRef = useRef(false);
  const lockedRef = useRef(true);
  const streamManagerRef = useRef<{ abort: () => void } | null>(null);
  const eventRefreshTimerRef = useRef<number | null>(null);

  const stopActiveStream = useCallback(() => {
    if (eventRefreshTimerRef.current !== null) {
      window.clearTimeout(eventRefreshTimerRef.current);
      eventRefreshTimerRef.current = null;
    }
    if (streamManagerRef.current) {
      const mgr = streamManagerRef.current;
      streamManagerRef.current = null;
      mgr.abort();
    }
  }, []);

  const clearStreamState = useCallback(() => {
    setStreamMode('idle');
    setStreamingText('');
    setStreamingPhase(null);
    setStreamFallbackNote(null);
    setRecentStreamEvents([]);
  }, []);

  const clearSessionState = useCallback(() => {
    setProjects([]);
    setSelectedProjectId(null);
    setSessions([]);
    setSelectedSessionId(null);
    setSessionTokenUsage(null);
    setTasks([]);
    setMessages([]);
    setSelectedTaskId(null);
    setActiveTask(null);
    setActivePlan(null);
    setToolExecutions([]);
    setApprovals([]);
    setTransitions([]);
    setFileModifications([]);
    setLogs([]);
    setReconciliation(null);
    setTaskTokenUsage(null);
    setProviderStatus(null);
    setOllamaConfig(null);
    setGeminiModels([]);
    setOllamaModels([]);
    setGeminiModelsError(null);
    setOllamaModelsError(null);
    setGeminiTestResult(null);
    setOllamaTestResult(null);
    setBannerError(null);
    setPollingAt(null);
    setBusyAction(null);
    setBusyApprovalId(null);
    clearStreamState();
  }, [clearStreamState]);

  const handleLock = useCallback(
    (reason?: string) => {
      lockedRef.current = true;
      stopActiveStream();
      setToken(null);
      clearSessionState();
      setAuthError(reason ?? null);
    },
    [clearSessionState, stopActiveStream]
  );

  const api = useMemo(() => {
    if (!token) return null;
    return createApiClient({
      token,
      onUnauthorized: (msg) => {
        handleLock(`Session locked: ${msg}`);
      },
    });
  }, [token, handleLock]);

  const handleUnlock = useCallback(
    async (candidateToken: string) => {
      setUnlocking(true);
      setAuthError(null);
      try {
        const probeClient = createApiClient({ token: candidateToken });
        const loadedProjects = await probeClient.listProjects();
        lockedRef.current = false;
        setToken(candidateToken);
        setProjects(loadedProjects);
        const firstProj = loadedProjects[0]?.id ?? null;
        setSelectedProjectId(firstProj);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          setAuthError('Access token rejected (401 Unauthorized). Check the startup token and try again.');
        } else {
          setAuthError(err instanceof Error ? err.message : 'Unable to reach server.');
        }
      } finally {
        setUnlocking(false);
      }
    },
    []
  );

  const loadProviderBasics = useCallback(async () => {
    if (!api || lockedRef.current) return;
    try {
      const [status, oCfg] = await Promise.all([api.getProviderStatus(), api.getOllamaConfig()]);
      if (lockedRef.current) return;
      setProviderStatus(status);
      setOllamaConfig(oCfg);
      if (status.gemini.configured) {
        api
          .getGeminiModels()
          .then((res) => {
            if (!lockedRef.current) {
              setGeminiModels(res.models);
              setGeminiModelsError(null);
            }
          })
          .catch((err) => {
            if (!lockedRef.current && !(err instanceof ApiError && err.status === 401)) {
              setGeminiModelsError(err instanceof Error ? err.message : 'Failed to list Gemini models.');
            }
          });
      }
      api
        .getOllamaModels(oCfg.endpoint)
        .then((res) => {
          if (!lockedRef.current) {
            setOllamaModels(res.models);
            setOllamaModelsError(null);
          }
        })
        .catch((err) => {
          if (!lockedRef.current && !(err instanceof ApiError && err.status === 401)) {
            setOllamaModelsError(err instanceof Error ? err.message : 'Ollama daemon unreachable.');
          }
        });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setBannerError(err instanceof Error ? err.message : 'Failed to load provider status.');
    }
  }, [api]);

  useEffect(() => {
    if (!api) return;
    void loadProviderBasics();
  }, [api, loadProviderBasics]);

  const refreshSessions = useCallback(
    async (projectId: string | null) => {
      if (!api || !projectId || lockedRef.current) {
        setSessions([]);
        setSelectedSessionId(null);
        return;
      }
      try {
        const res = await api.listSessions(projectId);
        if (lockedRef.current) return;
        setSessions(res.sessions);
        setSelectedSessionId((prev) =>
          prev && res.sessions.some((s) => s.id === prev) ? prev : (res.sessions[0]?.id ?? null)
        );
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) return;
        setBannerError(err instanceof Error ? err.message : 'Failed to load sessions.');
      }
    },
    [api]
  );

  useEffect(() => {
    if (!api || !selectedProjectId) {
      setSessions([]);
      setSelectedSessionId(null);
      return;
    }
    void refreshSessions(selectedProjectId);
  }, [api, selectedProjectId, refreshSessions]);

  const refreshTaskDetail = useCallback(
    async (taskId: string): Promise<AgentTaskRecord | null> => {
      if (!api || lockedRef.current) return null;
      const [taskRes, planRes, toolsRes, historyRes, reconRes] = await Promise.all([
        api.getTask(taskId),
        api.getTaskPlan(taskId),
        api.getTaskTools(taskId),
        api.getTaskHistory(taskId),
        api.getTaskReconciliation(taskId),
      ]);
      if (lockedRef.current) return null;
      setActiveTask(taskRes.task);
      setTaskTokenUsage(taskRes.tokenUsage);
      setActivePlan(planRes);
      setToolExecutions(toolsRes.toolExecutions);
      setApprovals(toolsRes.approvals);
      setTransitions(historyRes.transitions);
      setFileModifications(historyRes.fileModifications);
      setLogs(historyRes.logs);
      setReconciliation(reconRes);
      setPollingAt(formatShortTime(new Date().toISOString()));
      return taskRes.task;
    },
    [api]
  );

  const refreshSessionAndTask = useCallback(async () => {
    if (!api || !selectedSessionId || lockedRef.current || pollInFlightRef.current) return;
    pollInFlightRef.current = true;
    try {
      const detail = await api.getSessionDetail(selectedSessionId);
      if (lockedRef.current) return;
      setTasks(detail.tasks);
      setMessages(detail.messages);
      setSessionTokenUsage(detail.tokenUsage);
      setSessions((prev) =>
        prev.map((s) => (s.id === detail.session.id ? { ...detail.session, tokenUsage: detail.tokenUsage } : s))
      );

      const targetTaskId =
        selectedTaskId && detail.tasks.some((t) => t.id === selectedTaskId) ? selectedTaskId : null;
      if (targetTaskId) {
        await refreshTaskDetail(targetTaskId);
      } else if (selectedTaskId) {
        setSelectedTaskId(null);
        setActiveTask(null);
        setActivePlan(null);
        setToolExecutions([]);
        setApprovals([]);
        setTransitions([]);
        setFileModifications([]);
        setLogs([]);
        setReconciliation(null);
        setTaskTokenUsage(null);
      }
      if (!lockedRef.current) {
        setPollingAt(formatShortTime(new Date().toISOString()));
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      setBannerError(err instanceof Error ? err.message : 'Polling update failed.');
    } finally {
      pollInFlightRef.current = false;
    }
  }, [api, selectedSessionId, selectedTaskId, refreshTaskDetail]);

  // Initial session fetch when switching session (plus gentle fallback polling only when no task stream is active).
  useEffect(() => {
    if (!api || !selectedSessionId) return;
    void refreshSessionAndTask();
    if (selectedTaskId) return;
    const timer = window.setInterval(() => {
      void refreshSessionAndTask();
    }, POLL_INTERVAL_MS);
    return () => {
      window.clearInterval(timer);
    };
  }, [api, selectedSessionId, selectedTaskId, refreshSessionAndTask]);

  // Snapshot-first SSE stream for the selected task (falls back to 2-second polling on drop).
  useEffect(() => {
    stopActiveStream();
    clearStreamState();
    if (!api || !token || !selectedTaskId || lockedRef.current) return;

    const scheduleSnapshotRefresh = (targetTaskId: string) => {
      if (eventRefreshTimerRef.current !== null || lockedRef.current) return;
      eventRefreshTimerRef.current = window.setTimeout(() => {
        eventRefreshTimerRef.current = null;
        if (lockedRef.current) return;
        void refreshSessionAndTask();
        void refreshTaskDetail(targetTaskId).catch((err) => {
          if (!lockedRef.current && !(err instanceof ApiError && err.status === 401)) {
            setBannerError(err instanceof Error ? err.message : 'Failed to refresh task state.');
          }
        });
      }, 100);
    };

    const manager = startTaskStreamManager({
      taskId: selectedTaskId,
      token,
      pollIntervalMs: POLL_INTERVAL_MS,
      onFetchSnapshot: async () => {
        if (lockedRef.current) return true;
        const latest = await refreshTaskDetail(selectedTaskId);
        void refreshSessionAndTask();
        return Boolean(latest && isTerminalTaskState(latest.state));
      },
      onConnectionChange: (mode) => {
        if (!lockedRef.current) {
          setStreamMode(mode);
        }
      },
      onUnauthorized: (msg) => {
        handleLock(`Session locked: ${msg}`);
      },
      onEvent: (event) => {
        if (lockedRef.current) return;
        if (event.type === 'model.delta') {
          const payload = event.payload as { text?: string; phase?: 'planning' | 'execution' };
          if (typeof payload?.text === 'string') {
            setStreamingText(payload.text);
          }
          if (payload?.phase === 'planning' || payload?.phase === 'execution') {
            setStreamingPhase(payload.phase);
          }
          return;
        }

        setRecentStreamEvents((prev) => [...prev.slice(-49), event]);

        if (event.type === 'model.request_started') {
          const payload = event.payload as { phase?: 'planning' | 'execution' };
          setStreamingText('');
          setStreamFallbackNote(null);
          setStreamingPhase(payload?.phase ?? null);
        } else if (event.type === 'model.stream_fallback') {
          const payload = event.payload as { reason?: string };
          setStreamFallbackNote(
            typeof payload?.reason === 'string'
              ? payload.reason
              : 'Provider does not support streaming; used non-streaming response.'
          );
        } else if (event.type === 'model.response_completed') {
          setStreamingText('');
          setStreamingPhase(null);
          scheduleSnapshotRefresh(selectedTaskId);
        } else if (event.type === 'token.usage') {
          const payload = event.payload as {
            totalTokens?: number;
            promptTokens?: number;
            completionTokens?: number;
          };
          if (
            typeof payload?.totalTokens === 'number' &&
            typeof payload?.promptTokens === 'number' &&
            typeof payload?.completionTokens === 'number'
          ) {
            setTaskTokenUsage({
              totalTokens: payload.totalTokens,
              promptTokens: payload.promptTokens,
              completionTokens: payload.completionTokens,
            });
          }
        } else if (event.type === 'approval.requested') {
          setActiveTab('approvals');
          scheduleSnapshotRefresh(selectedTaskId);
        } else if (event.type === 'stream.end') {
          setStreamingText('');
          setStreamingPhase(null);
          scheduleSnapshotRefresh(selectedTaskId);
        } else {
          scheduleSnapshotRefresh(selectedTaskId);
        }
      },
    });

    streamManagerRef.current = manager;
    return () => {
      stopActiveStream();
    };
  }, [
    api,
    token,
    selectedTaskId,
    refreshTaskDetail,
    refreshSessionAndTask,
    handleLock,
    stopActiveStream,
    clearStreamState,
  ]);

  const handleSelectProject = (projectId: string) => {
    setSelectedProjectId(projectId);
    setSelectedSessionId(null);
    setSelectedTaskId(null);
    setActiveTask(null);
  };

  const handleSelectSession = (sessionId: string) => {
    setSelectedSessionId(sessionId);
    setSelectedTaskId(null);
    setActiveTask(null);
    setMainView('workspace');
  };

  const handleSelectTask = (taskId: string | null) => {
    setSelectedTaskId(taskId);
    setMainView('workspace');
    if (!taskId) {
      setActiveTask(null);
      setActivePlan(null);
      setToolExecutions([]);
      setApprovals([]);
      setTransitions([]);
      setFileModifications([]);
      setLogs([]);
      setReconciliation(null);
      setTaskTokenUsage(null);
    }
  };

  const handleCreateProject = async (input: { name: string; rootPath: string }) => {
    if (!api) return;
    setBannerError(null);
    try {
      const created = await api.createProject(input);
      const updatedProjects = await api.listProjects();
      setProjects(updatedProjects);
      setSelectedProjectId(created.projectId);
      setSelectedSessionId(null);
      setSelectedTaskId(null);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        setBannerError(err instanceof Error ? err.message : 'Failed to register project.');
      }
      throw err;
    }
  };

  const handleCreateSession = async (input: {
    projectId: string;
    title: string;
    provider: ProviderName;
    model: string;
    permissionMode: PermissionMode;
    ollamaEndpoint?: string;
  }) => {
    if (!api) return;
    setBannerError(null);
    try {
      const { session } = await api.createSession(input);
      await refreshSessions(input.projectId);
      setSelectedSessionId(session.id);
      setSelectedTaskId(null);
      setMainView('workspace');
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        setBannerError(err instanceof Error ? err.message : 'Failed to create session.');
      }
      throw err;
    }
  };

  const handleCreateAndStartTask = async (input: {
    goal: string;
    permissionMode: PermissionMode;
    limits?: TaskLimitsInput;
  }) => {
    if (!api || !selectedSessionId) return;
    setBusyAction('create-task');
    setBannerError(null);
    try {
      const { task } = await api.createTask({
        sessionId: selectedSessionId,
        goal: input.goal,
        permissionMode: input.permissionMode,
        limits: input.limits,
      });
      setSelectedTaskId(task.id);
      setActiveTask(task);
      setActiveTab('plan');
      // Kick off execution in background while 2-second polling tracks live progress.
      api
        .startTask(task.id)
        .then((res) => {
          if (lockedRef.current) return;
          setActiveTask(res.task);
          setActivePlan(res.plan);
          setTransitions(res.transitions);
          setFileModifications(res.fileModifications);
          setTaskTokenUsage(res.tokenUsage);
          if (res.pendingApprovals.length > 0) {
            setActiveTab('approvals');
          }
          void refreshTaskDetail(task.id);
        })
        .catch((err) => {
          if (!lockedRef.current && !(err instanceof ApiError && err.status === 401)) {
            setBannerError(err instanceof Error ? err.message : 'Task execution failed.');
            void refreshTaskDetail(task.id);
          }
        });
      void refreshSessionAndTask();
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        setBannerError(err instanceof Error ? err.message : 'Failed to create task.');
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleStartTask = async (taskId: string) => {
    if (!api) return;
    setBusyAction('start-task');
    setBannerError(null);
    try {
      const res = await api.startTask(taskId);
      setActiveTask(res.task);
      setActivePlan(res.plan);
      setTransitions(res.transitions);
      setFileModifications(res.fileModifications);
      setTaskTokenUsage(res.tokenUsage);
      if (res.pendingApprovals.length > 0) setActiveTab('approvals');
      await refreshTaskDetail(taskId);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        setBannerError(err instanceof Error ? err.message : 'Failed to start task.');
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleCancelTask = async (taskId: string) => {
    if (!api) return;
    setBusyAction('cancel-task');
    setBannerError(null);
    try {
      const res = await api.cancelTask(taskId, 'Cancelled by operator from UI.');
      setActiveTask(res.task);
      await refreshTaskDetail(taskId);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        setBannerError(err instanceof Error ? err.message : 'Failed to cancel task.');
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleResumeTask = async (taskId: string, reconciliations?: ReconciliationEntry[]) => {
    if (!api) return;
    setBusyAction('resume-task');
    setBannerError(null);
    try {
      const res = await api.resumeTask(taskId, reconciliations);
      setActiveTask(res.task);
      setActivePlan(res.plan);
      setTransitions(res.transitions);
      setFileModifications(res.fileModifications);
      setTaskTokenUsage(res.tokenUsage);
      if (res.pendingApprovals.length > 0) setActiveTab('approvals');
      await refreshTaskDetail(taskId);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        setBannerError(err instanceof Error ? err.message : 'Failed to resume task.');
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleRefreshReconciliation = async (taskId: string) => {
    if (!api) return;
    setBusyAction('reconciliation');
    setBannerError(null);
    try {
      const res = await api.getTaskReconciliation(taskId);
      setReconciliation(res);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        setBannerError(err instanceof Error ? err.message : 'Failed to inspect disk state.');
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleApprove = async (approval: ApprovalRequestRecord, note?: string) => {
    if (!api) return;
    setBusyApprovalId(approval.id);
    setBannerError(null);
    try {
      await api.approveRequest(approval.id, {
        sessionId: approval.session_id,
        taskId: approval.task_id,
        note,
        decidedBy: 'operator',
      });
      await refreshTaskDetail(approval.task_id);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        setBannerError(err instanceof Error ? err.message : 'Failed to approve request.');
      }
    } finally {
      setBusyApprovalId(null);
    }
  };

  const handleReject = async (approval: ApprovalRequestRecord, note?: string) => {
    if (!api) return;
    setBusyApprovalId(approval.id);
    setBannerError(null);
    try {
      await api.rejectRequest(approval.id, {
        sessionId: approval.session_id,
        taskId: approval.task_id,
        note,
        decidedBy: 'operator',
      });
      await refreshTaskDetail(approval.task_id);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        setBannerError(err instanceof Error ? err.message : 'Failed to reject request.');
      }
    } finally {
      setBusyApprovalId(null);
    }
  };

  const handleRefreshGeminiModels = async () => {
    if (!api) return;
    setBusyAction('gemini-models');
    setGeminiModelsError(null);
    try {
      const res = await api.getGeminiModels();
      setGeminiModels(res.models);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        setGeminiModelsError(err instanceof Error ? err.message : 'Failed to list Gemini models.');
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleRefreshOllamaModels = async (endpoint?: string) => {
    if (!api) return;
    setBusyAction('ollama-models');
    setOllamaModelsError(null);
    try {
      const res = await api.getOllamaModels(endpoint);
      setOllamaModels(res.models);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        setOllamaModelsError(err instanceof Error ? err.message : 'Failed to list Ollama models.');
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveOllamaEndpoint = async (endpoint: string | null) => {
    if (!api) return;
    setBusyAction('save-ollama');
    setBannerError(null);
    setOllamaModelsError(null);
    try {
      const updated = await api.updateOllamaConfig(endpoint);
      setOllamaConfig(updated);
      setProviderStatus((prev) =>
        prev
          ? {
              ...prev,
              ollama: {
                endpoint: updated.endpoint,
                configuredEndpoint: updated.configuredEndpoint,
                source: updated.source,
                allowedHostsConfigured: prev.ollama.allowedHostsConfigured,
              },
            }
          : prev
      );
      await handleRefreshOllamaModels(updated.endpoint);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        setBannerError(err instanceof Error ? err.message : 'Failed to update Ollama endpoint.');
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleTestGemini = async (model: string) => {
    if (!api) return;
    setBusyAction('test-gemini');
    setBannerError(null);
    try {
      const res = await api.testProvider({ provider: 'gemini', model });
      setGeminiTestResult(res);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        setBannerError(err instanceof Error ? err.message : 'Gemini connection test failed.');
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleTestOllama = async (model: string, endpoint?: string) => {
    if (!api) return;
    setBusyAction('test-ollama');
    setBannerError(null);
    try {
      const res = await api.testProvider({ provider: 'ollama', model: model || undefined, endpoint });
      setOllamaTestResult(res);
      if (res.models) {
        setOllamaModels(res.models);
        setOllamaModelsError(null);
      }
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        setBannerError(err instanceof Error ? err.message : 'Ollama probe failed.');
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleApplyProviderToSession = async (input: {
    provider: ProviderName;
    model: string;
    ollamaEndpoint?: string | null;
  }) => {
    if (!api || !selectedSessionId) return;
    setBusyAction('apply-provider');
    setBannerError(null);
    try {
      const { session, tokenUsage } = await api.switchSessionProvider(selectedSessionId, input);
      setSessions((prev) => prev.map((s) => (s.id === session.id ? { ...session, tokenUsage } : s)));
      setSessionTokenUsage(tokenUsage);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        setBannerError(err instanceof Error ? err.message : 'Failed to switch session provider.');
      }
    } finally {
      setBusyAction(null);
    }
  };

  if (!token) {
    return <UnlockScreen onUnlock={handleUnlock} errorMessage={authError} submitting={unlocking} />;
  }

  const activeSession = sessions.find((s) => s.id === selectedSessionId) ?? null;
  const activeProject = projects.find((p) => p.id === selectedProjectId) ?? null;
  const defaultGeminiModel = providerStatus?.gemini.defaultModel || 'gemini-2.5-flash';

  return (
    <div className="min-h-screen lg:h-screen lg:overflow-hidden bg-[#090d14] text-slate-200 flex flex-col lg:flex-row">
      <Sidebar
        projects={projects}
        sessions={sessions}
        tasks={tasks}
        selectedProjectId={selectedProjectId}
        selectedSessionId={selectedSessionId}
        selectedTaskId={selectedTaskId}
        defaultGeminiModel={defaultGeminiModel}
        onSelectProject={handleSelectProject}
        onSelectSession={handleSelectSession}
        onSelectTask={handleSelectTask}
        onCreateProject={handleCreateProject}
        onCreateSession={handleCreateSession}
        onLock={() => handleLock()}
        pollingAt={pollingAt}
      />

      <div className="flex-1 min-w-0 flex flex-col lg:h-screen lg:overflow-hidden">
        <header className="px-6 py-4 border-b border-slate-800 bg-[#0b1019] shrink-0 flex flex-wrap items-center justify-between gap-4">
          <div className="min-w-0">
            <div className="text-xs text-slate-400 flex flex-wrap items-center gap-1.5">
              <span>{activeProject?.name ?? 'No project'}</span>
              <span aria-hidden="true">/</span>
              <span className="text-slate-200">{activeSession?.title ?? 'No session'}</span>
            </div>
            <div className="text-xs text-slate-500 mt-0.5">
              Gemini server key:{' '}
              <span className={providerStatus?.gemini.configured ? 'text-emerald-400' : 'text-amber-300'}>
                {providerStatus ? (providerStatus.gemini.configured ? 'Configured' : 'Not configured') : 'Checking'}
              </span>
              {activeSession && (
                <>
                  {' · '}
                  <span className="font-mono text-slate-300">
                    {activeSession.provider} / {activeSession.model}
                  </span>
                </>
              )}
            </div>
          </div>

          <nav className="flex items-center gap-1 p-1 bg-slate-900 rounded-md border border-slate-800 shrink-0" aria-label="Workspace view">
            <button
              type="button"
              onClick={() => setMainView('workspace')}
              className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                mainView === 'workspace' ? 'bg-slate-800 text-slate-100' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Tasks & Diffs
            </button>
            <button
              type="button"
              onClick={() => setMainView('providers')}
              className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                mainView === 'providers' ? 'bg-slate-800 text-slate-100' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Providers
            </button>
          </nav>
        </header>

        <div className="flex-1 overflow-y-auto">
        <main className="px-6 py-6 max-w-6xl w-full mx-auto space-y-5">
          {bannerError && (
            <div
              role="alert"
              className="rounded-md border border-rose-500/40 bg-rose-950/35 px-4 py-3 flex items-start justify-between gap-3 text-sm text-rose-200"
            >
              <p className="whitespace-pre-wrap break-words min-w-0">{bannerError}</p>
              <button
                type="button"
                onClick={() => setBannerError(null)}
                className="text-xs text-rose-300 hover:text-rose-100 underline whitespace-nowrap shrink-0"
              >
                Dismiss
              </button>
            </div>
          )}

          {mainView === 'providers' ? (
            <ProviderPanel
              providerStatus={providerStatus}
              ollamaConfig={ollamaConfig}
              geminiModels={geminiModels}
              ollamaModels={ollamaModels}
              geminiModelsError={geminiModelsError}
              ollamaModelsError={ollamaModelsError}
              activeSession={activeSession}
              geminiTestResult={geminiTestResult}
              ollamaTestResult={ollamaTestResult}
              busyAction={busyAction}
              onRefreshGeminiModels={handleRefreshGeminiModels}
              onRefreshOllamaModels={handleRefreshOllamaModels}
              onSaveOllamaEndpoint={handleSaveOllamaEndpoint}
              onTestGemini={handleTestGemini}
              onTestOllama={handleTestOllama}
              onApplyToSession={handleApplyProviderToSession}
            />
          ) : !activeSession ? (
            <div className="border border-dashed border-slate-800 rounded-lg px-6 py-16 text-center space-y-2">
              <h2 className="text-base font-semibold text-slate-200">Select or create a session</h2>
              <p className="text-sm text-slate-400 max-w-md mx-auto">
                Register an authorized project workspace and start a session in the sidebar to run tasks, review
                approvals, and inspect diffs.
              </p>
            </div>
          ) : (
            <TaskWorkspace
              session={activeSession}
              task={activeTask}
              plan={activePlan}
              toolExecutions={toolExecutions}
              approvals={approvals}
              messages={messages}
              transitions={transitions}
              fileModifications={fileModifications}
              logs={logs}
              reconciliation={reconciliation}
              taskTokenUsage={taskTokenUsage}
              sessionTokenUsage={sessionTokenUsage}
              activeTab={activeTab}
              onChangeTab={setActiveTab}
              onCreateAndStartTask={handleCreateAndStartTask}
              onStartTask={handleStartTask}
              onCancelTask={handleCancelTask}
              onResumeTask={handleResumeTask}
              onRefreshReconciliation={handleRefreshReconciliation}
              onApprove={handleApprove}
              onReject={handleReject}
              busyAction={busyAction}
              busyApprovalId={busyApprovalId}
              streamMode={streamMode}
              streamingText={streamingText}
              streamingPhase={streamingPhase}
              streamFallbackNote={streamFallbackNote}
              recentStreamEvents={recentStreamEvents}
            />
          )}
        </main>
        </div>
      </div>
    </div>
  );
}
