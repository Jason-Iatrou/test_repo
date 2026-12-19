export type PermissionMode = 'read_only' | 'approval_required' | 'autonomous_editing';
export type ProviderName = 'gemini' | 'ollama';

export type AgentState =
  | 'pending'
  | 'planning'
  | 'awaiting_approval'
  | 'executing'
  | 'validating'
  | 'verifying'
  | 'debugging'
  | 'paused_recovery'
  | 'completed'
  | 'completed_with_warnings'
  | 'partially_completed'
  | 'failed'
  | 'cancelled';

export interface TokenUsageSummary {
  totalTokens: number;
  promptTokens: number;
  completionTokens: number;
  taskCount?: number;
}

export interface ProjectRecord {
  id: string;
  name: string;
  root_path: string;
  created_at: string;
  updated_at: string;
}

export interface SessionRecord {
  id: string;
  project_id: string;
  title: string;
  provider: string;
  model: string;
  ollama_endpoint?: string | null;
  status: string;
  permission_mode?: PermissionMode;
  created_at: string;
  updated_at: string;
  tokenUsage?: TokenUsageSummary;
}

export interface MessageRecord {
  id: string;
  session_id: string;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  provider: string | null;
  model: string | null;
  tool_calls: string | null;
  tool_results: string | null;
  raw_steps?: string | null;
  tokens: number;
  created_at: string;
}

export interface AgentTaskRecord {
  id: string;
  session_id: string;
  project_id: string;
  goal: string;
  state: AgentState;
  permission_mode: PermissionMode;
  provider: string;
  model: string;
  max_iterations: number;
  max_tool_calls: number;
  max_duration_ms: number;
  max_context_tokens: number;
  max_tool_output_chars: number;
  iterations_used: number;
  tool_calls_used: number;
  tokens_used: number;
  prompt_tokens_used: number;
  completion_tokens_used: number;
  active_run_token: string | null;
  last_error: string | null;
  completion_summary: string | null;
  validation_evidence: string | null;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface TaskStateTransitionRecord {
  id: string;
  task_id: string;
  session_id: string;
  from_state: AgentState;
  to_state: AgentState;
  reason: string | null;
  error_details: string | null;
  created_at: string;
}

export interface ExecutionPlanRecord {
  id: string;
  session_id: string;
  task_id: string;
  task_description: string;
  intended_outcome: string | null;
  relevant_files: string | null;
  risks: string | null;
  required_tools: string | null;
  plan_json: string | null;
  validated: number;
  status: string;
  created_at: string;
  updated_at: string | null;
}

export interface TaskItemRecord {
  id: string;
  plan_id: string;
  title: string;
  description: string | null;
  status: string;
  dependencies: string | null;
  expected_output: string | null;
  acceptance_criteria: string | null;
  related_files: string | null;
  completion_evidence: string | null;
  step_order: number;
}

export interface PlanBundle {
  plan: ExecutionPlanRecord;
  items: TaskItemRecord[];
}

export interface FileDiffPresentation {
  path: string;
  format: 'unified' | 'new_file' | 'summary' | 'unavailable';
  isFullDiff: boolean;
  redacted: boolean;
  truncated: boolean;
  originalBytes: number;
  displayedBytes: number;
  beforeBytes: number;
  afterBytes: number;
  reason?: string;
  diffText: string;
}

export interface PackageScriptPreview {
  name: string;
  phase: 'pre' | 'main' | 'post';
  command: string;
}

export interface CommandPreviewMetadata {
  command: string;
  args: string[];
  resolvedExecutablePath: string;
  resolvedEntryScriptPath?: string;
  resolvedShimPath?: string;
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  maxOutputBytes: number;
  packageScripts?: PackageScriptPreview[];
  packageScriptNote?: string;
  isWindowsScriptShim?: boolean;
}

export interface DiffPresentationMetadata {
  format: 'unified' | 'new_file' | 'summary' | 'command' | 'unavailable';
  isFullDiff: boolean;
  redacted: boolean;
  truncated: boolean;
  originalBytes: number;
  displayedBytes: number;
  beforeBytes: number;
  afterBytes: number;
  reason?: string;
  fileDiffs?: FileDiffPresentation[];
  commandPreview?: CommandPreviewMetadata;
}

export interface ApprovalRequestRecord {
  id: string;
  session_id: string;
  task_id: string;
  operation_id: string;
  proposal_operation_id: string | null;
  execution_operation_id: string | null;
  tool_name: string;
  target_file: string | null;
  intended_action: string;
  reason: string;
  proposed_changes: string | null;
  diff_metadata: string | null;
  diffMetadata?: DiffPresentationMetadata | null;
  tool_arguments: string;
  tool_call_id: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled';
  decided_by: string | null;
  decision_note: string | null;
  created_at: string;
  decided_at: string | null;
}

export interface ToolExecutionRecord {
  id: string;
  operation_id: string;
  task_id: string;
  session_id: string;
  tool_call_id: string;
  tool_name: string;
  arguments_json: string;
  approval_id: string | null;
  proposal_operation_id: string | null;
  status:
    | 'pending'
    | 'awaiting_approval'
    | 'proposed'
    | 'running'
    | 'succeeded'
    | 'failed'
    | 'rejected'
    | 'cancelled'
    | 'timed_out_cancelled'
    | 'outcome_unknown';
  output_text: string | null;
  output_truncated: number;
  error_message: string | null;
  duration_ms: number;
  created_at: string;
  completed_at: string | null;
}

export interface FileModificationRecord {
  id: string;
  project_id: string;
  session_id: string;
  task_id: string;
  operation_id: string;
  relative_path: string;
  action: 'created' | 'modified';
  existed_before: number;
  before_sha256: string | null;
  after_sha256: string;
  created_at: string;
}

export interface AgentLogRecord {
  id: string;
  session_id: string;
  task_id: string | null;
  category: string;
  level: 'info' | 'warn' | 'error';
  message: string;
  metadata: string | null;
  created_at: string;
}

export interface JournalRecord {
  operation_id: string;
  session_id: string;
  task_id: string | null;
  operation_type: string;
  tool_name: string;
  arguments: string;
  input_metadata: string | null;
  output_metadata: string | null;
  provider: string | null;
  model: string | null;
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'outcome_unknown';
  result: string | null;
  error: string | null;
  recovery_reason: string | null;
  started_at: string | null;
  ended_at: string | null;
  created_at: string;
  updated_at: string;
}

export type ReconciliationClassification =
  | 'confirmed_success'
  | 'confirmed_no_side_effect'
  | 'partially_applied'
  | 'outcome_still_unknown';

export interface TargetReconciliationDiagnostic {
  targetPath: string;
  classification: ReconciliationClassification;
  existedBefore: boolean | null;
  beforeSha256: string | null;
  expectedAfterSha256: string | null;
  expectedSizeBytes: number | null;
  actualState: {
    inspected: boolean;
    exists?: boolean;
    isFile?: boolean;
    size?: number;
    sha256?: string;
    inspectionError?: string;
  };
}

export interface ReconciliationDiagnostic {
  operationId: string;
  toolName: string;
  targetPath: string | null;
  classification: ReconciliationClassification;
  explanation: string;
  mutationStarted: boolean | null;
  mutationCommitted: boolean | null;
  expectedState: {
    existedBefore: boolean | null;
    beforeSha256: string | null;
    expectedAfterSha256: string | null;
    expectedSizeBytes: number | null;
  };
  actualState: {
    inspected: boolean;
    exists?: boolean;
    isFile?: boolean;
    size?: number;
    sha256?: string;
    inspectionError?: string;
  };
  targetDiagnostics?: TargetReconciliationDiagnostic[];
  childPid?: number | null;
  commandInfo?: {
    command: string;
    args: string[];
    resolvedExecutablePath: string;
    cwd: string;
  } | null;
  recordedFileModificationId: string | null;
}

export interface ReconciliationResponse {
  taskId: string;
  state: AgentState;
  unknownCount: number;
  diagnostics: ReconciliationDiagnostic[];
}

export interface ReconciliationEntry {
  operationId: string;
  resolution: 'succeeded' | 'failed';
  note?: string;
}

export interface ProbeRawDiagnostic {
  provider: string;
  model: string;
  endpoint?: string;
  httpStatus?: number | null;
  advertisedCapabilities?: string[] | null;
  templateHasTools?: boolean | null;
  doneReason?: string | null;
  assistantContent?: string | null;
  toolCalls?: unknown[] | null;
  steps?: unknown[] | null;
  rawResponseJson?: string | null;
  rawResponseTruncated?: boolean;
  error?: string | null;
}

export interface ProviderCapability {
  model: string;
  supportsTools: boolean;
  advertisedToolSupport: boolean | null;
  functionalProbePassed: boolean;
  probeExecuted: boolean;
  error?: string;
  notes: string;
  warning?: string;
  rawProbe?: ProbeRawDiagnostic;
}

export interface ProviderStatusResponse {
  gemini: {
    configured: boolean;
    defaultModel: string;
  };
  ollama: {
    endpoint: string;
    configuredEndpoint: string | null;
    source: 'session' | 'app_settings' | 'env' | 'default';
    allowedHostsConfigured: boolean;
  };
}

export interface ProviderTestResponse {
  endpoint?: string;
  connection: {
    success: boolean;
    message: string;
  };
  capabilities: ProviderCapability;
  models?: string[];
}

export interface OllamaConfigResponse {
  endpoint: string;
  configuredEndpoint: string | null;
  source: 'app_settings' | 'env' | 'default';
  allowedHostsConfigured?: boolean;
}

export interface TaskLimitsInput {
  maxIterations?: number;
  maxToolCalls?: number;
  maxDurationMs?: number;
  maxContextTokens?: number;
  maxToolOutputChars?: number;
}

export interface WorkspaceFileEntry {
  name: string;
  path: string;
  type: 'file' | 'directory';
  size?: number;
}

export type DurableTaskEventType =
  | 'task.state_changed'
  | 'plan.updated'
  | 'model.request_started'
  | 'model.stream_fallback'
  | 'model.response_completed'
  | 'tool.proposed'
  | 'approval.requested'
  | 'approval.decided'
  | 'tool.started'
  | 'tool.finished'
  | 'token.usage'
  | 'task.error'
  | 'task.cancelled'
  | 'stream.end';

export type TaskEventType = DurableTaskEventType | 'model.delta';

export interface TaskEventEnvelope<TPayload = Record<string, unknown>> {
  id?: number;
  taskId: string;
  sessionId: string;
  type: TaskEventType;
  timestamp: string;
  payload: TPayload;
}

export type StreamConnectionMode = 'idle' | 'connecting' | 'live' | 'polling_fallback' | 'closed';

