import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { ApprovalPanel } from './components/ApprovalPanel';
import { ReconciliationPanel } from './components/ReconciliationPanel';
import { assessDiffSafety } from './lib/security';
import type { ApprovalRequestRecord, ReconciliationDiagnostic } from './types';

test('Stage 2 UI: ApprovalPanel renders per-file diffs as plain text and requires extra confirmation when any file is masked or unavailable', () => {
  const approval: ApprovalRequestRecord = {
    id: 'appr-me-1',
    session_id: 's1',
    task_id: 't1',
    operation_id: 'op-1',
    proposal_operation_id: 'prop-1',
    execution_operation_id: null,
    tool_name: 'apply_multi_edit',
    target_file: '2 files',
    intended_action: 'Apply multi-file edit batch (2 files): a.ts, b.ts',
    reason: 'Permission mode approval_required requires approval for modify operations.',
    proposed_changes: '--- a/a.ts\n+++ b/a.ts\n@@ -1,1 +1,1 @@\n-old\n+<script>alert(1)</script>',
    diff_metadata: null,
    diffMetadata: {
      format: 'unified',
      isFullDiff: true, // Intentionally true on parent to verify client rolls up per-file flags fail-closed
      redacted: false,
      truncated: false,
      originalBytes: 200,
      displayedBytes: 200,
      beforeBytes: 50,
      afterBytes: 80,
      fileDiffs: [
        {
          path: 'a.ts',
          format: 'unified',
          isFullDiff: true,
          redacted: false,
          truncated: false,
          originalBytes: 80,
          displayedBytes: 80,
          beforeBytes: 20,
          afterBytes: 30,
          diffText: '--- a/a.ts\n+++ b/a.ts\n@@ -1,1 +1,1 @@\n-old\n+<script>alert(1)</script>',
        },
        {
          path: 'b.ts',
          format: 'unified',
          isFullDiff: false,
          redacted: true,
          truncated: false,
          originalBytes: 120,
          displayedBytes: 120,
          beforeBytes: 30,
          afterBytes: 50,
          reason: 'Sensitive values were redacted from this file diff.',
          diffText: '--- a/b.ts\n+++ b/b.ts\n@@ -1,1 +1,1 @@\n-k=old\n+k=[REDACTED_API_KEY]',
        },
      ],
    },
    tool_arguments: '{}',
    tool_call_id: 'mc-1',
    status: 'pending',
    decided_by: null,
    decision_note: null,
    created_at: '2026-12-19T00:00:00Z',
    decided_at: null,
  };

  const safety = assessDiffSafety(approval);
  assert.equal(safety.isRedacted, true);
  assert.equal(safety.requiresExtraConfirmation, true);

  const html = renderToStaticMarkup(
    <ApprovalPanel
      approvals={[approval]}
      onApprove={async () => {}}
      onReject={async () => {}}
      busyApprovalId={null}
    />
  );

  assert.ok(html.includes('data-testid="multi-file-diffs-appr-me-1"'));
  assert.ok(html.includes('data-testid="file-diff-a.ts"'));
  assert.ok(html.includes('data-testid="file-diff-b.ts"'));
  // Script tags must be HTML-escaped plain text, never executable DOM elements
  assert.equal(html.includes('<script>alert(1)</script>'), false);
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('Redacted'));
  assert.ok(html.includes('I understand the full unredacted diff cannot be shown above'));
  assert.ok(html.includes('disabled=""'));
});

test('Stage 2 UI: ReconciliationPanel displays per-file before, expected, and actual hashes as plain text', () => {
  const diag: ReconciliationDiagnostic = {
    operationId: 'op-batch-1',
    toolName: 'apply_multi_edit',
    targetPath: 'f1.txt, f2.txt',
    classification: 'partially_applied',
    explanation: 'Multi-file batch partially applied (1/2 files match expected after-hash).',
    mutationStarted: true,
    mutationCommitted: false,
    expectedState: {
      existedBefore: true,
      beforeSha256: 'aaa',
      expectedAfterSha256: 'bbb',
      expectedSizeBytes: 10,
    },
    actualState: { inspected: true, exists: true, isFile: true, sha256: 'bbb' },
    targetDiagnostics: [
      {
        targetPath: 'f1.txt',
        classification: 'confirmed_success',
        existedBefore: true,
        beforeSha256: '111111before',
        expectedAfterSha256: '222222after',
        expectedSizeBytes: 10,
        actualState: { inspected: true, exists: true, isFile: true, sha256: '222222after' },
      },
      {
        targetPath: 'f2.txt',
        classification: 'confirmed_no_side_effect',
        existedBefore: false,
        beforeSha256: null,
        expectedAfterSha256: '333333after',
        expectedSizeBytes: 12,
        actualState: { inspected: true, exists: false },
      },
    ],
    recordedFileModificationId: null,
  };

  const html = renderToStaticMarkup(
    <ReconciliationPanel
      diagnostics={[diag]}
      onResumeWithResolutions={async () => {}}
      onRefresh={async () => {}}
      busy={false}
    />
  );

  assert.ok(html.includes('data-testid="multi-file-recovery-op-batch-1"'));
  assert.ok(html.includes('f1.txt'));
  assert.ok(html.includes('111111before'));
  assert.ok(html.includes('222222after'));
  assert.ok(html.includes('f2.txt'));
  assert.ok(html.includes('(did not exist)'));
  assert.ok(html.includes('(missing on disk)'));
  assert.ok(html.includes('333333after'));
});
