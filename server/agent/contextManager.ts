import type { ChatMessage } from '../providers.js';
import type { MessageRecord } from '../sessionService.js';
import { SessionService } from '../sessionService.js';
import type { ApprovalRequestRecord } from './approvalManager.js';
import type {
  AgentTaskRecord,
  ContextSnapshotRecord,
  ExecutionPlanRecord,
  FileModificationRecord,
  TaskItemRecord,
  TaskStore,
} from './taskStore.js';

export interface ContextBuildResult {
  systemInstruction: string;
  messages: ChatMessage[];
  estimatedTokens: number;
  maxTokens: number;
  compacted: boolean;
  includedFiles: string[];
  omittedItems: string[];
  summaryText: string;
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function estimateMessageTokens(msg: ChatMessage): number {
  if (msg.role === 'system' || msg.role === 'user') {
    return estimateTokens(msg.content) + 4;
  }
  if (msg.role === 'assistant') {
    const tcLen = msg.toolCalls ? JSON.stringify(msg.toolCalls).length : 0;
    const rawLen = msg.rawSteps ? JSON.stringify(msg.rawSteps).length : 0;
    return estimateTokens(msg.content) + Math.ceil(Math.max(tcLen, rawLen) / 4) + 4;
  }
  const trLen = msg.toolResults ? JSON.stringify(msg.toolResults).length : 0;
  return estimateTokens(msg.content || '') + Math.ceil(trLen / 4) + 4;
}

interface CompactionUnit {
  indices: number[];
  minIndex: number;
  tokens: number;
  protected: boolean;
}

export class ContextManager {
  private readonly taskStore: TaskStore;

  constructor(taskStore: TaskStore) {
    this.taskStore = taskStore;
  }

  /**
   * Deduplicates repeated read_file / write_file / edit_file tool result payloads for the same file path
   * so identical stale file bodies are not sent repeatedly across turns.
   */
  private deduplicateFileReads(messages: ChatMessage[]): {
    deduplicated: ChatMessage[];
    includedFiles: string[];
    omittedDuplicates: string[];
  } {
    const callIdToPath = new Map<string, string>();
    for (const msg of messages) {
      if (msg.role === 'assistant' && msg.toolCalls) {
        for (const tc of msg.toolCalls) {
          if (
            (tc.name === 'read_file' || tc.name === 'write_file' || tc.name === 'edit_file') &&
            typeof tc.arguments?.path === 'string'
          ) {
            callIdToPath.set(tc.id, tc.arguments.path);
          }
        }
      }
    }

    // Track the latest index in messages where each file path appeared as a tool result
    const latestIndexByPath = new Map<string, number>();
    messages.forEach((msg, idx) => {
      if (msg.role === 'tool') {
        for (const tr of msg.toolResults) {
          const p = callIdToPath.get(tr.callId);
          if (p) latestIndexByPath.set(p, idx);
        }
      }
    });

    const omittedDuplicates: string[] = [];
    const includedFiles = Array.from(latestIndexByPath.keys());

    const deduplicated = messages.map((msg, idx) => {
      if (msg.role !== 'tool') return msg;
      const nextResults = msg.toolResults.map((tr) => {
        const p = callIdToPath.get(tr.callId);
        if (p && latestIndexByPath.get(p) !== idx && tr.result.length > 240) {
          omittedDuplicates.push(`Superseded file payload for '${p}' (call ${tr.callId})`);
          return {
            ...tr,
            result: JSON.stringify({
              path: p,
              note: 'Earlier file snapshot superseded by a newer read/modification later in this session.',
            }),
          };
        }
        return tr;
      });
      return { ...msg, toolResults: nextResults };
    });

    return { deduplicated, includedFiles, omittedDuplicates };
  }

  /**
   * Groups messages into atomic compaction units so each assistant tool-call message
   * and all corresponding tool-result message(s) are either kept or compacted together.
   */
  private buildCompactionUnits(messages: ChatMessage[]): CompactionUnit[] {
    const n = messages.length;
    if (n === 0) return [];

    const parent = Array.from({ length: n }, (_, i) => i);
    const find = (x: number): number => {
      while (parent[x] !== x) {
        parent[x] = parent[parent[x]];
        x = parent[x];
      }
      return x;
    };
    const union = (a: number, b: number): void => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) {
        if (ra < rb) parent[rb] = ra;
        else parent[ra] = rb;
      }
    };

    const callIdToAssistantIdx = new Map<string, number>();
    const resolvedCallIds = new Set<string>();

    messages.forEach((msg, idx) => {
      if (msg.role === 'assistant' && msg.toolCalls && msg.toolCalls.length > 0) {
        for (const tc of msg.toolCalls) {
          if (tc.id) {
            callIdToAssistantIdx.set(tc.id, idx);
          }
        }
      } else if (msg.role === 'tool' && msg.toolResults && msg.toolResults.length > 0) {
        for (const tr of msg.toolResults) {
          if (tr.callId) {
            resolvedCallIds.add(tr.callId);
            const assistantIdx = callIdToAssistantIdx.get(tr.callId);
            if (assistantIdx !== undefined) {
              union(assistantIdx, idx);
            }
          }
        }
      }
    });

    const protectedIndices = new Set<number>();
    const tailStart = Math.max(0, n - 4);
    for (let i = tailStart; i < n; i++) {
      protectedIndices.add(i);
    }
    messages.forEach((msg, idx) => {
      if (msg.role === 'assistant' && msg.toolCalls) {
        if (msg.toolCalls.some((tc) => !resolvedCallIds.has(tc.id))) {
          protectedIndices.add(idx);
        }
      }
    });

    const groups = new Map<number, number[]>();
    for (let i = 0; i < n; i++) {
      const root = find(i);
      const list = groups.get(root);
      if (list) list.push(i);
      else groups.set(root, [i]);
    }

    const units: CompactionUnit[] = [];
    for (const indices of groups.values()) {
      const tokens = indices.reduce((sum, idx) => sum + estimateMessageTokens(messages[idx]), 0);
      const isProtected = indices.some((idx) => protectedIndices.has(idx));
      units.push({
        indices,
        minIndex: indices[0],
        tokens,
        protected: isProtected,
      });
    }

    units.sort((a, b) => a.minIndex - b.minIndex);
    return units;
  }

  public buildContext(params: {
    task: AgentTaskRecord;
    iteration: number;
    projectInfoSummary?: string;
    planBundle?: { plan: ExecutionPlanRecord; items: TaskItemRecord[] };
    pendingApprovals?: ApprovalRequestRecord[];
    fileModifications?: FileModificationRecord[];
    rawMessages: MessageRecord[];
    extraDirective?: string;
    persistSnapshot?: boolean;
  }): ContextBuildResult {
    const {
      task,
      iteration,
      projectInfoSummary,
      planBundle,
      pendingApprovals = [],
      fileModifications = [],
      rawMessages,
      extraDirective,
      persistSnapshot = true,
    } = params;

    const planSummary = planBundle
      ? [
          `Intended outcome: ${planBundle.plan.intended_outcome || planBundle.plan.task_description}`,
          `Relevant files: ${planBundle.plan.relevant_files || '[]'}`,
          `Steps:`,
          ...planBundle.items.map(
            (item, i) =>
              `  ${i + 1}. [${item.status}] ${item.title} — ${item.description || ''} (Expected: ${item.expected_output || 'n/a'} | Acceptance: ${item.acceptance_criteria || 'n/a'})`
          ),
        ].join('\n')
      : 'No plan recorded yet.';

    const approvalSummary =
      pendingApprovals.length > 0
        ? pendingApprovals
            .map(
              (a) =>
                `- Pending approval ${a.id}: ${a.tool_name} on ${a.target_file || '(workspace)'} — ${a.intended_action}`
            )
            .join('\n')
        : 'None';

    const modSummary =
      fileModifications.length > 0
        ? fileModifications
            .map((m) => `- [${m.action}] ${m.relative_path} (sha256: ${m.after_sha256.slice(0, 12)})`)
            .join('\n')
        : 'None yet';

    const systemInstruction = [
      `You are OpenCode Studio's autonomous coding agent operating strictly inside an authorized project workspace.`,
      `Task ID: ${task.id} | Session ID: ${task.session_id} | State: ${task.state} | Permission Mode: ${task.permission_mode}`,
      `Budget: iteration ${iteration}/${task.max_iterations}, tool calls ${task.tool_calls_used}/${task.max_tool_calls}.`,
      `Goal: ${task.goal}`,
      projectInfoSummary ? `Project Context:\n${projectInfoSummary}` : '',
      `Execution Plan:\n${planSummary}`,
      `Agent-Owned File Modifications:\n${modSummary}`,
      pendingApprovals.length > 0 ? `Pending Approvals (must preserve):\n${approvalSummary}` : '',
      extraDirective ? `Current Directive:\n${extraDirective}` : '',
      `Rules: Inspect existing files before modifying. Verify any created or edited files by reading them back before declaring completion.`,
    ]
      .filter(Boolean)
      .join('\n\n');

    const chatMessages = SessionService.toChatMessages(rawMessages);
    const { deduplicated, includedFiles, omittedDuplicates } = this.deduplicateFileReads(chatMessages);
    const omittedItems = [...omittedDuplicates];

    const maxTokens = task.max_context_tokens;
    const systemTokens = estimateTokens(systemInstruction);
    const availableHistoryTokens = Math.max(200, maxTokens - systemTokens);

    let workingMessages = [...deduplicated];
    let compacted = omittedDuplicates.length > 0;
    let summaryText = '';

    const calcTotal = (msgs: ChatMessage[]) =>
      msgs.reduce((sum, m) => sum + estimateMessageTokens(m), 0);

    if (calcTotal(workingMessages) > availableHistoryTokens) {
      compacted = true;
      const units = this.buildCompactionUnits(workingMessages);
      const keepIndices = new Set<number>();
      let retainedTokens = 0;

      // Deterministic atomic compaction: summarize oldest non-protected call/result units until within budget
      for (let uIdx = 0; uIdx < units.length; uIdx++) {
        const unit = units[uIdx];
        const currentRemainingBudget = availableHistoryTokens - retainedTokens;
        const tailUnitTokens = units
          .slice(uIdx)
          .reduce((acc, item) => acc + item.tokens, 0);

        if (unit.protected || tailUnitTokens <= currentRemainingBudget) {
          for (const idx of unit.indices) {
            keepIndices.add(idx);
          }
          retainedTokens += unit.tokens;
        }
      }

      const compactSummaries: string[] = [];
      const retained: ChatMessage[] = [];
      for (let i = 0; i < workingMessages.length; i++) {
        const msg = workingMessages[i];
        if (keepIndices.has(i)) {
          retained.push(msg);
          continue;
        }

        if (msg.role === 'user' || msg.role === 'assistant') {
          const snippet = msg.content.replace(/\s+/g, ' ').slice(0, 140);
          const tcNames =
            msg.role === 'assistant' && msg.toolCalls
              ? ` [tools: ${msg.toolCalls.map((t) => t.name).join(', ')}]`
              : '';
          compactSummaries.push(`${msg.role}${tcNames}: ${snippet}`);
          omittedItems.push(`Compacted ${msg.role} message #${i}`);
        } else if (msg.role === 'tool') {
          const toolNames = msg.toolResults.map((r) => `${r.name}(${r.isError ? 'err' : 'ok'})`).join(', ');
          compactSummaries.push(`tool results: ${toolNames}`);
          omittedItems.push(`Compacted tool result #${i}`);
        }
      }

      if (compactSummaries.length > 0) {
        summaryText = `Deterministic History Compaction (${compactSummaries.length} earlier turns):\n${compactSummaries
          .slice(-20)
          .map((s) => `- ${s}`)
          .join('\n')}`;
        const summaryMsg: ChatMessage = {
          role: 'user',
          content: `[Compacted Earlier Execution Summary]\n${summaryText}`,
        };
        workingMessages = [summaryMsg, ...retained];
      } else {
        workingMessages = retained;
      }
    }

    const estimatedTokens = systemTokens + calcTotal(workingMessages);
    if (!summaryText) {
      summaryText = compacted
        ? `Deduplicated ${omittedDuplicates.length} superseded file payload(s).`
        : `Full context within budget (${estimatedTokens}/${maxTokens} tokens).`;
    }

    if (persistSnapshot) {
      this.taskStore.saveContextSnapshot({
        sessionId: task.session_id,
        taskId: task.id,
        iteration,
        estimatedTokens,
        maxTokens,
        compacted,
        includedFiles,
        omittedItems,
        summaryText,
      });
    }

    return {
      systemInstruction,
      messages: workingMessages,
      estimatedTokens,
      maxTokens,
      compacted,
      includedFiles,
      omittedItems,
      summaryText,
    };
  }

  public getLatestContextForTask(taskId: string): ContextSnapshotRecord | undefined {
    const snapshots = this.taskStore.getContextSnapshotsForTask(taskId);
    return snapshots.length > 0 ? snapshots[snapshots.length - 1] : undefined;
  }
}
