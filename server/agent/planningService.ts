import type { ModelProvider } from '../providers.js';
import { ExecutionJournalManager } from '../journal.js';
import { redactSecrets } from '../security.js';
import type {
  AgentTaskRecord,
  ExecutionPlanRecord,
  PlanStepInput,
  StructuredPlanInput,
  TaskItemRecord,
  TaskStore,
} from './taskStore.js';
import type { ToolRegistry } from './toolRegistry.js';
import { invokeProviderWithStreamingEvents } from './providerStream.js';

export class PlanningError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlanningError';
  }
}

function extractJsonObject(text: string): Record<string, any> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  // Strip optional markdown JSON code fences
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenceMatch ? fenceMatch[1].trim() : trimmed;

  try {
    const parsed = JSON.parse(candidate);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    const firstBrace = candidate.indexOf('{');
    const lastBrace = candidate.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        const sliced = candidate.slice(firstBrace, lastBrace + 1);
        const parsed = JSON.parse(sliced);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

export class PlanningService {
  private readonly taskStore: TaskStore;
  private readonly journal: ExecutionJournalManager;
  private readonly toolRegistry: ToolRegistry;

  constructor(taskStore: TaskStore, toolRegistry: ToolRegistry) {
    this.taskStore = taskStore;
    this.journal = taskStore.getJournal();
    this.toolRegistry = toolRegistry;
  }

  public validatePlanStructure(
    rawPlan: unknown,
    task: AgentTaskRecord
  ): { valid: boolean; plan?: StructuredPlanInput; errors: string[] } {
    const errors: string[] = [];
    if (!rawPlan || typeof rawPlan !== 'object' || Array.isArray(rawPlan)) {
      return { valid: false, errors: ['Plan must be a structured JSON object.'] };
    }

    const obj = rawPlan as Record<string, any>;
    const intendedOutcome =
      typeof obj.intendedOutcome === 'string' && obj.intendedOutcome.trim()
        ? obj.intendedOutcome.trim()
        : '';
    if (!intendedOutcome) {
      errors.push("Plan missing non-empty 'intendedOutcome'.");
    }

    const relevantFiles = Array.isArray(obj.relevantFiles)
      ? obj.relevantFiles.map((f) => String(f)).filter(Boolean)
      : [];
    const risks = Array.isArray(obj.risks)
      ? obj.risks.map((r) => String(r)).filter(Boolean)
      : [];
    const requiredTools = Array.isArray(obj.requiredTools)
      ? obj.requiredTools.map((t) => String(t)).filter(Boolean)
      : [];

    for (const toolName of requiredTools) {
      if (!this.toolRegistry.has(toolName)) {
        errors.push(`Plan references unknown tool '${toolName}'.`);
      } else if (
        task.permission_mode === 'read_only' &&
        (toolName === 'write_file' || toolName === 'edit_file')
      ) {
        errors.push(
          `Plan requires '${toolName}' which is prohibited in 'read_only' permission mode.`
        );
      }
    }

    if (!Array.isArray(obj.steps) || obj.steps.length === 0) {
      errors.push("Plan must include a non-empty 'steps' array.");
      return { valid: false, errors };
    }

    const seenIds = new Set<string>();
    const steps: PlanStepInput[] = [];

    for (let i = 0; i < obj.steps.length; i++) {
      const s = obj.steps[i];
      if (!s || typeof s !== 'object') {
        errors.push(`Step ${i} is not an object.`);
        continue;
      }
      const id = typeof s.id === 'string' && s.id.trim() ? s.id.trim() : `step-${i + 1}`;
      if (seenIds.has(id)) {
        errors.push(`Duplicate step ID '${id}'.`);
      }
      seenIds.add(id);

      const description =
        typeof s.description === 'string' && s.description.trim() ? s.description.trim() : '';
      const title =
        typeof s.title === 'string' && s.title.trim()
          ? s.title.trim()
          : description.slice(0, 60) || `Step ${i + 1}`;
      const expectedOutput =
        typeof s.expectedOutput === 'string' && s.expectedOutput.trim()
          ? s.expectedOutput.trim()
          : '';
      const acceptanceCriteria =
        typeof s.acceptanceCriteria === 'string' && s.acceptanceCriteria.trim()
          ? s.acceptanceCriteria.trim()
          : '';
      const dependencies = Array.isArray(s.dependencies)
        ? s.dependencies.map((d: any) => String(d)).filter(Boolean)
        : [];
      const relatedFiles = Array.isArray(s.relatedFiles)
        ? s.relatedFiles.map((f: any) => String(f)).filter(Boolean)
        : [];

      if (!description) {
        errors.push(`Step '${id}' missing non-empty 'description'.`);
      }
      if (!expectedOutput) {
        errors.push(`Step '${id}' missing concrete 'expectedOutput'.`);
      }
      if (!acceptanceCriteria) {
        errors.push(`Step '${id}' missing measurable 'acceptanceCriteria'.`);
      }

      steps.push({
        id,
        title,
        description,
        dependencies,
        expectedOutput,
        acceptanceCriteria,
        relatedFiles,
        status: 'pending',
      });
    }

    // Verify all step dependencies reference defined step IDs and contain no self/forward cycles
    for (const step of steps) {
      for (const dep of step.dependencies) {
        if (!seenIds.has(dep)) {
          errors.push(`Step '${step.id}' depends on unknown step '${dep}'.`);
        }
        if (dep === step.id) {
          errors.push(`Step '${step.id}' cannot depend on itself.`);
        }
      }
    }

    // Cycle check via DFS
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const stepMap = new Map(steps.map((s) => [s.id, s]));
    const hasCycle = (id: string): boolean => {
      if (visiting.has(id)) return true;
      if (visited.has(id)) return false;
      visiting.add(id);
      const step = stepMap.get(id);
      if (step) {
        for (const dep of step.dependencies) {
          if (hasCycle(dep)) return true;
        }
      }
      visiting.delete(id);
      visited.add(id);
      return false;
    };
    for (const step of steps) {
      if (hasCycle(step.id)) {
        errors.push(`Circular dependency detected involving step '${step.id}'.`);
        break;
      }
    }

    if (errors.length > 0) {
      return { valid: false, errors };
    }

    return {
      valid: true,
      plan: {
        intendedOutcome,
        relevantFiles,
        risks,
        requiredTools,
        steps,
      },
      errors: [],
    };
  }

  public async createAndValidatePlan(params: {
    task: AgentTaskRecord;
    provider: ModelProvider;
    projectSummary: string;
    abortSignal?: AbortSignal;
  }): Promise<{ plan: ExecutionPlanRecord; items: TaskItemRecord[] }> {
    const { task, provider, projectSummary, abortSignal } = params;
    const availableTools = this.toolRegistry
      .listTools()
      .map((t) => `${t.name}: ${t.description}`)
      .join('\n- ');

    const planningSystem = [
      `You are the planning module of OpenCode Studio.`,
      `Analyze the user's request and produce ONLY a valid JSON object representing a structured execution plan.`,
      `Do NOT execute tools or assume files exist without verifying during execution.`,
      `Permission mode: ${task.permission_mode}.`,
      `Registered tools:\n- ${availableTools}`,
      `Required JSON format:
{
  "intendedOutcome": "concise summary of expected outcome",
  "relevantFiles": ["relative/path.ts"],
  "risks": ["potential risks or uncertainties"],
  "requiredTools": ["list_directory", "read_file"],
  "steps": [
    {
      "id": "step-1",
      "title": "Short step title",
      "description": "Concrete step action",
      "dependencies": [],
      "expectedOutput": "Concrete deliverable or artifact produced by this step",
      "acceptanceCriteria": "Measurable verification condition proving the output is acceptable",
      "relatedFiles": ["relative/path.ts"]
    }
  ]
}`,
    ].join('\n\n');

    const opId = this.journal.createTraceOperation({
      sessionId: task.session_id,
      taskId: task.id,
      operationType: 'model_request',
      name: 'planning_request',
      inputMetadata: { goal: task.goal, phase: 'planning' },
      provider: provider.name,
      model: task.model,
      initialStatus: 'running',
    });

    this.taskStore.logEvent({
      sessionId: task.session_id,
      taskId: task.id,
      category: 'provider_request',
      level: 'info',
      message: `Requesting structured plan from ${provider.name}/${task.model}.`,
    });

    let responseText = '';
    try {
      const response = await invokeProviderWithStreamingEvents({
        eventService: this.taskStore.getEventService(),
        taskId: task.id,
        sessionId: task.session_id,
        phase: 'planning',
        provider,
        request: {
          model: task.model,
          systemInstruction: planningSystem,
          messages: [
            {
              role: 'user',
              content: `Task Goal: ${task.goal}\n\nWorkspace Summary:\n${projectSummary}`,
            },
          ],
          abortSignal,
        },
      });
      responseText = response.content || '';
      const promptTokens = response.promptTokens ?? 0;
      const completionTokens = response.completionTokens ?? 0;
      const tokensUsed = response.tokensUsed ?? (promptTokens + completionTokens);
      if (tokensUsed > 0 || promptTokens > 0 || completionTokens > 0) {
        this.taskStore.incrementCounters(task.id, {
          tokensUsed,
          promptTokens,
          completionTokens,
        });
      }
      this.journal.updateStatus(opId, 'succeeded', {
        tokensUsed,
        promptTokens,
        completionTokens,
        responseLength: responseText.length,
      });
    } catch (err: any) {
      const safeErr = redactSecrets(err?.message || 'Planning model request failed.');
      this.journal.updateStatus(opId, 'failed', undefined, safeErr);
      if (abortSignal?.aborted || err?.name === 'AbortError') {
        const abortErr = new Error(safeErr);
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      throw new PlanningError(safeErr);
    }

    const parsed = extractJsonObject(responseText);
    const validation = this.validatePlanStructure(parsed, task);
    if (!validation.valid || !validation.plan) {
      const msg = `Generated plan failed validation: ${validation.errors.join('; ')}`;
      this.taskStore.logEvent({
        sessionId: task.session_id,
        taskId: task.id,
        category: 'validation',
        level: 'error',
        message: msg,
      });
      throw new PlanningError(msg);
    }

    const saved = this.taskStore.savePlan(
      task.id,
      task.session_id,
      task.goal,
      validation.plan,
      true
    );

    this.taskStore.logEvent({
      sessionId: task.session_id,
      taskId: task.id,
      category: 'lifecycle',
      level: 'info',
      message: `Validated execution plan '${saved.plan.id}' with ${saved.items.length} step(s).`,
      metadata: {
        planId: saved.plan.id,
        requiredTools: validation.plan.requiredTools,
        stepCount: saved.items.length,
      },
    });

    return saved;
  }
}
