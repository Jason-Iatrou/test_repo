import type {
  AgentLogRecord,
  AgentTaskRecord,
  ApprovalRequestRecord,
  FileModificationRecord,
  JournalRecord,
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
  TaskLimitsInput,
  TaskStateTransitionRecord,
  TokenUsageSummary,
  ToolExecutionRecord,
} from '../types';
import { buildAuthHeaders } from './security';

export class ApiError extends Error {
  public readonly status: number;
  public readonly details?: unknown;

  constructor(message: string, status: number, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.details = details;
  }
}

export interface ApiClientOptions {
  token: string;
  onUnauthorized?: (message: string) => void;
  fetchImpl?: typeof fetch;
}

/**
 * Memory-only authenticated HTTP client.
 * Tokens are only ever passed in the `Authorization: Bearer` header—never in URLs,
 * query strings, cookies, localStorage, or sessionStorage.
 */
export function createApiClient(options: ApiClientOptions) {
  const fetchFn = options.fetchImpl ?? fetch;

  async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const hasBody = init.body !== undefined;
    const headers = buildAuthHeaders(options.token, {
      ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers as Record<string, string> | undefined),
    });

    const response = await fetchFn(path, {
      ...init,
      headers,
      credentials: 'same-origin',
    });

    let payload: any = null;
    const contentType = response.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
    } else {
      const text = await response.text().catch(() => '');
      payload = text ? { error: text } : null;
    }

    if (response.status === 401) {
      const message =
        typeof payload?.error === 'string' && payload.error.trim()
          ? payload.error
          : 'Unauthorized: invalid or expired access token.';
      options.onUnauthorized?.(message);
      throw new ApiError(message, 401, payload?.details);
    }

    if (!response.ok) {
      const message =
        typeof payload?.error === 'string' && payload.error.trim()
          ? payload.error
          : `Request failed with status ${response.status}.`;
      throw new ApiError(message, response.status, payload?.details);
    }

    return payload as T;
  }

  return {
    listProjects(): Promise<ProjectRecord[]> {
      return request<ProjectRecord[]>('/api/projects');
    },

    createProject(input: { name: string; rootPath: string; id?: string }): Promise<{
      success: boolean;
      projectId: string;
      rootPath: string;
    }> {
      return request('/api/projects', {
        method: 'POST',
        body: JSON.stringify(input),
      });
    },

    listSessions(projectId?: string): Promise<{ sessions: SessionRecord[] }> {
      const url = projectId
        ? `/api/projects/${encodeURIComponent(projectId)}/sessions`
        : '/api/sessions';
      return request(url);
    },

    createSession(input: {
      projectId: string;
      title: string;
      provider: ProviderName;
      model: string;
      permissionMode: PermissionMode;
      ollamaEndpoint?: string | null;
    }): Promise<{ session: SessionRecord }> {
      return request('/api/sessions', {
        method: 'POST',
        body: JSON.stringify(input),
      });
    },

    getSessionDetail(sessionId: string): Promise<{
      session: SessionRecord;
      tasks: AgentTaskRecord[];
      messages: MessageRecord[];
      tokenUsage: TokenUsageSummary;
    }> {
      return request(`/api/sessions/${encodeURIComponent(sessionId)}`);
    },

    switchSessionProvider(
      sessionId: string,
      input: { provider: ProviderName; model: string; ollamaEndpoint?: string | null }
    ): Promise<{ session: SessionRecord; tokenUsage: TokenUsageSummary }> {
      return request(`/api/sessions/${encodeURIComponent(sessionId)}/provider`, {
        method: 'PATCH',
        body: JSON.stringify(input),
      });
    },

    getProviderStatus(): Promise<ProviderStatusResponse> {
      return request('/api/providers/status');
    },

    getGeminiModels(): Promise<{ provider: 'gemini'; defaultModel: string; models: string[] }> {
      return request('/api/providers/gemini/models');
    },

    getOllamaConfig(): Promise<OllamaConfigResponse> {
      return request('/api/providers/ollama/config');
    },

    updateOllamaConfig(endpoint: string | null): Promise<OllamaConfigResponse> {
      return request('/api/providers/ollama/config', {
        method: 'PUT',
        body: JSON.stringify({ endpoint }),
      });
    },

    getOllamaModels(endpoint?: string): Promise<{ provider: 'ollama'; endpoint: string; models: string[] }> {
      const url = endpoint
        ? `/api/providers/ollama/models?endpoint=${encodeURIComponent(endpoint)}`
        : '/api/providers/ollama/models';
      return request(url);
    },

    testProvider(input: {
      provider: ProviderName;
      model?: string;
      endpoint?: string;
    }): Promise<ProviderTestResponse> {
      // Never sends or accepts a Gemini API key from the browser.
      return request('/api/providers/test', {
        method: 'POST',
        body: JSON.stringify({
          provider: input.provider,
          ...(input.model ? { model: input.model } : {}),
          ...(input.provider === 'ollama' && input.endpoint ? { endpoint: input.endpoint } : {}),
        }),
      });
    },

    createTask(input: {
      sessionId: string;
      goal: string;
      permissionMode?: PermissionMode;
      provider?: ProviderName;
      model?: string;
      limits?: TaskLimitsInput;
    }): Promise<{ task: AgentTaskRecord }> {
      return request('/api/tasks', {
        method: 'POST',
        body: JSON.stringify(input),
      });
    },

    startTask(taskId: string): Promise<{
      task: AgentTaskRecord;
      plan: PlanBundle | null;
      transitions: TaskStateTransitionRecord[];
      fileModifications: FileModificationRecord[];
      pendingApprovals: ApprovalRequestRecord[];
      tokenUsage: TokenUsageSummary;
    }> {
      return request(`/api/tasks/${encodeURIComponent(taskId)}/start`, {
        method: 'POST',
      });
    },

    getTask(taskId: string): Promise<{
      task: AgentTaskRecord;
      transitions: TaskStateTransitionRecord[];
      fileModifications: FileModificationRecord[];
      pendingApprovals: ApprovalRequestRecord[];
      tokenUsage: TokenUsageSummary;
    }> {
      return request(`/api/tasks/${encodeURIComponent(taskId)}`);
    },

    async getTaskPlan(taskId: string): Promise<PlanBundle | null> {
      try {
        return await request<PlanBundle>(`/api/tasks/${encodeURIComponent(taskId)}/plan`);
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) {
          return null;
        }
        throw err;
      }
    },

    getTaskTools(taskId: string): Promise<{
      taskId: string;
      toolExecutions: ToolExecutionRecord[];
      approvals: ApprovalRequestRecord[];
    }> {
      return request(`/api/tasks/${encodeURIComponent(taskId)}/tools`);
    },

    getTaskHistory(taskId: string): Promise<{
      task: AgentTaskRecord;
      journal: JournalRecord[];
      logs: AgentLogRecord[];
      transitions: TaskStateTransitionRecord[];
      fileModifications: FileModificationRecord[];
    }> {
      return request(`/api/tasks/${encodeURIComponent(taskId)}/history`);
    },

    getTaskReconciliation(taskId: string): Promise<ReconciliationResponse> {
      return request(`/api/tasks/${encodeURIComponent(taskId)}/reconciliation`);
    },

    cancelTask(taskId: string, reason?: string): Promise<{ task: AgentTaskRecord }> {
      return request(`/api/tasks/${encodeURIComponent(taskId)}/cancel`, {
        method: 'POST',
        body: JSON.stringify({ reason }),
      });
    },

    resumeTask(
      taskId: string,
      reconciliations?: ReconciliationEntry[]
    ): Promise<{
      task: AgentTaskRecord;
      plan: PlanBundle | null;
      transitions: TaskStateTransitionRecord[];
      fileModifications: FileModificationRecord[];
      pendingApprovals: ApprovalRequestRecord[];
      tokenUsage: TokenUsageSummary;
    }> {
      return request(`/api/tasks/${encodeURIComponent(taskId)}/resume`, {
        method: 'POST',
        body: JSON.stringify(reconciliations && reconciliations.length > 0 ? { reconciliations } : {}),
      });
    },

    approveRequest(
      approvalId: string,
      input: { sessionId: string; taskId: string; note?: string; decidedBy?: string }
    ): Promise<{ approval: ApprovalRequestRecord; task: AgentTaskRecord | null }> {
      return request(`/api/approvals/${encodeURIComponent(approvalId)}/approve`, {
        method: 'POST',
        body: JSON.stringify(input),
      });
    },

    rejectRequest(
      approvalId: string,
      input: { sessionId: string; taskId: string; note?: string; decidedBy?: string }
    ): Promise<{ approval: ApprovalRequestRecord; task: AgentTaskRecord | null }> {
      return request(`/api/approvals/${encodeURIComponent(approvalId)}/reject`, {
        method: 'POST',
        body: JSON.stringify(input),
      });
    },
  };
}
