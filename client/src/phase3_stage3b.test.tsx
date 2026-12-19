import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ApprovalPanel } from './components/ApprovalPanel';
import { ReconciliationPanel } from './components/ReconciliationPanel';
import type { ApprovalRequestRecord, ReconciliationDiagnostic } from './types';

test('Stage 3b UI: ApprovalPanel renders run_tests command details, resolved package.json script, and detached-process warning', () => {
  const approval: ApprovalRequestRecord = {
    id: 'appr-test-1',
    session_id: 'sess-1',
    task_id: 'task-1',
    operation_id: 'op-1',
    proposal_operation_id: 'pop-1',
    execution_operation_id: null,
    tool_name: 'run_tests',
    target_file: '.',
    intended_action: 'Run tests: npm ["test"]',
    reason: "Permission mode 'autonomous_editing' requires approval for 'execute' operations.",
    proposed_changes: 'Command: npm',
    diff_metadata: null,
    diffMetadata: {
      format: 'command',
      isFullDiff: true,
      redacted: false,
      truncated: false,
      originalBytes: 100,
      displayedBytes: 100,
      beforeBytes: 0,
      afterBytes: 0,
      commandPreview: {
        command: 'npm',
        args: ['test'],
        resolvedExecutablePath: '/usr/bin/npm',
        cwd: '/workspace/demo',
        env: { PATH: '/usr/bin:/bin', CI: 'true' },
        timeoutMs: 120000,
        maxOutputBytes: 65536,
        packageScripts: [{ name: 'test', phase: 'main', command: 'node --test' }],
      },
    },
    tool_arguments: JSON.stringify({ command: 'npm', args: ['test'] }),
    tool_call_id: 'tc-test-1',
    status: 'pending',
    decided_by: null,
    decision_note: null,
    created_at: '2026-12-19T00:00:00.000Z',
    decided_at: null,
  };

  const html = renderToStaticMarkup(
    React.createElement(ApprovalPanel, {
      approvals: [approval],
      onApprove: async () => {},
      onReject: async () => {},
      busyApprovalId: null,
    })
  );

  assert.ok(html.includes('run_tests'));
  assert.ok(html.includes('node --test'));
  assert.ok(html.includes('Not an OS-level sandbox'));
  assert.ok(html.includes('setsid/detached'));
  assert.ok(html.includes('may still be running'));
});

test('Stage 3b UI: ReconciliationPanel shows run_tests PID and detached-process warning', () => {
  const diag: ReconciliationDiagnostic = {
    operationId: 'op-tests-crash',
    toolName: 'run_tests',
    targetPath: '.',
    classification: 'outcome_still_unknown',
    explanation: 'Command execution was interrupted.',
    mutationStarted: true,
    mutationCommitted: false,
    expectedState: {
      existedBefore: null,
      beforeSha256: null,
      expectedAfterSha256: null,
      expectedSizeBytes: null,
    },
    actualState: { inspected: false },
    childPid: 98765,
    commandInfo: {
      command: '/usr/bin/node',
      args: ['--test'],
      resolvedExecutablePath: '/usr/bin/node',
      cwd: '/workspace/demo',
    },
    recordedFileModificationId: null,
  };

  const html = renderToStaticMarkup(
    React.createElement(ReconciliationPanel, {
      diagnostics: [diag],
      onResumeWithResolutions: async () => {},
      onRefresh: async () => {},
      busy: false,
    })
  );

  assert.ok(html.includes('Process PID: 98765'));
  assert.ok(html.includes('setsid/detached'));
  assert.ok(html.includes('may still be running even after stopping this PID'));
});
