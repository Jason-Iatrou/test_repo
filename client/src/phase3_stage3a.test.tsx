import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ApprovalPanel } from './components/ApprovalPanel';
import { ReconciliationPanel } from './components/ReconciliationPanel';
import type { ApprovalRequestRecord, ReconciliationDiagnostic } from './types';

test('Stage 3a UI: ApprovalPanel renders command details, package.json script text, and minimal env as plain text', () => {
  const approval: ApprovalRequestRecord = {
    id: 'appr-cmd-1',
    session_id: 'sess-1',
    task_id: 'task-1',
    operation_id: 'op-1',
    proposal_operation_id: 'pop-1',
    execution_operation_id: null,
    tool_name: 'execute_command',
    target_file: '.',
    intended_action: 'Execute command: npm ["run","build"]',
    reason: "Permission mode 'approval_required' requires approval for 'execute' operations.",
    proposed_changes: 'Command: npm',
    diff_metadata: null,
    diffMetadata: {
      format: 'command',
      isFullDiff: true,
      redacted: false,
      truncated: false,
      originalBytes: 120,
      displayedBytes: 120,
      beforeBytes: 0,
      afterBytes: 0,
      commandPreview: {
        command: 'npm',
        args: ['run', 'build', '<script>alert(1)</script>'],
        resolvedExecutablePath: '/usr/bin/npm',
        cwd: '/workspace/demo',
        env: { PATH: '/usr/bin:/bin', CI: 'true' },
        timeoutMs: 30000,
        maxOutputBytes: 65536,
        packageScripts: [
          { name: 'prebuild', phase: 'pre', command: 'echo <img src=x onerror=alert(2)>' },
          { name: 'build', phase: 'main', command: 'vite build' },
        ],
      },
    },
    tool_arguments: JSON.stringify({ command: 'npm', args: ['run', 'build'] }),
    tool_call_id: 'tc-1',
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

  assert.ok(html.includes('command-preview-appr-cmd-1'));
  assert.ok(html.includes('/usr/bin/npm'));
  assert.ok(html.includes('/workspace/demo'));
  assert.ok(html.includes('PATH=/usr/bin:/bin'));
  assert.ok(html.includes('CI=true'));
  assert.ok(html.includes('vite build'));
  assert.ok(html.includes('Full command preview'));
  // HTML/script payloads must be escaped as text, never emitted raw
  assert.equal(html.includes('<script>alert(1)</script>'), false);
  assert.equal(html.includes('<img src=x onerror=alert(2)>'), false);
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(2)&gt;'));

  // Redacted command preview must require extra confirmation (Approve disabled initially)
  const redactedApproval: ApprovalRequestRecord = {
    ...approval,
    id: 'appr-cmd-redacted',
    diffMetadata: {
      ...approval.diffMetadata!,
      isFullDiff: false,
      redacted: true,
      reason: 'Sensitive values were redacted.',
    },
  };
  const redactedHtml = renderToStaticMarkup(
    React.createElement(ApprovalPanel, {
      approvals: [redactedApproval],
      onApprove: async () => {},
      onReject: async () => {},
      busyApprovalId: null,
    })
  );
  assert.ok(redactedHtml.includes('Incomplete or masked diff (Redacted)'));
  assert.match(redactedHtml, /<button[^>]*disabled=""[^>]*>[\s\S]*?Approve<\/button>/);
});

test('Stage 3a UI: ReconciliationPanel shows interrupted command PID and manual-stop warning', () => {
  const diag: ReconciliationDiagnostic = {
    operationId: 'op-cmd-crash',
    toolName: 'execute_command',
    targetPath: '.',
    classification: 'outcome_still_unknown',
    explanation: 'Command execution was interrupted and its outcome is unknown.',
    mutationStarted: true,
    mutationCommitted: false,
    expectedState: {
      existedBefore: null,
      beforeSha256: null,
      expectedAfterSha256: null,
      expectedSizeBytes: null,
    },
    actualState: { inspected: false },
    childPid: 42424,
    commandInfo: {
      command: '/usr/bin/node',
      args: ['-e', 'setTimeout(() => {}, 10000)'],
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

  assert.ok(html.includes('command-recovery-op-cmd-crash'));
  assert.ok(html.includes('Process PID: 42424'));
  assert.ok(html.includes('will NOT be re-run automatically'));
  assert.ok(html.includes('never killed automatically'));
  assert.ok(html.includes('/usr/bin/node'));
  assert.ok(html.includes('/workspace/demo'));
});
