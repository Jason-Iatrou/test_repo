import type { AgentState, ApprovalRequestRecord, DiffPresentationMetadata } from '../types';

export interface DiffSafetyAssessment {
  requiresExtraConfirmation: boolean;
  reasons: string[];
  badgeLabel: string;
  isRedacted: boolean;
  isTruncated: boolean;
  isUnavailable: boolean;
  isSummaryOnly: boolean;
  isFullDiff: boolean;
}

export interface ParsedDiffLine {
  key: string;
  kind: 'meta' | 'hunk' | 'add' | 'del' | 'context';
  text: string;
  oldLine: number | null;
  newLine: number | null;
}

export function resolveDiffMetadata(approval: ApprovalRequestRecord): DiffPresentationMetadata | null {
  if (approval.diffMetadata && typeof approval.diffMetadata === 'object') {
    return approval.diffMetadata;
  }
  if (typeof approval.diff_metadata === 'string' && approval.diff_metadata.trim()) {
    try {
      const parsed = JSON.parse(approval.diff_metadata);
      return parsed && typeof parsed === 'object' ? (parsed as DiffPresentationMetadata) : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Evaluates whether an approval's proposed diff is safe to approve with a single click
 * or requires an explicit extra confirmation checkbox before Approve is enabled.
 * Fails closed: missing metadata or missing diff text requires extra confirmation.
 */
export function assessDiffSafety(approval: ApprovalRequestRecord): DiffSafetyAssessment {
  const meta = resolveDiffMetadata(approval);
  const reasons: string[] = [];

  const fileDiffs = Array.isArray(meta?.fileDiffs) ? meta.fileDiffs : [];
  const anyFileRedacted = fileDiffs.some((fd) => fd.redacted);
  const anyFileTruncated = fileDiffs.some((fd) => fd.truncated);
  const anyFileUnavailable = fileDiffs.some((fd) => fd.format === 'unavailable' || !fd.diffText);
  const anyFileSummary = fileDiffs.some((fd) => fd.format === 'summary');
  const anyFileIncomplete = fileDiffs.some((fd) => !fd.isFullDiff);

  const hasText = typeof approval.proposed_changes === 'string' && approval.proposed_changes.length > 0;
  const isRedacted = Boolean(meta?.redacted || anyFileRedacted);
  const isTruncated = Boolean(meta?.truncated || anyFileTruncated);
  const isUnavailable = !hasText || meta?.format === 'unavailable' || anyFileUnavailable;
  const isSummaryOnly = meta?.format === 'summary' || anyFileSummary;
  const isFullDiff = Boolean(
    meta && meta.isFullDiff && !isRedacted && !isTruncated && !anyFileUnavailable && !anyFileIncomplete && hasText
  );

  if (isRedacted) {
    reasons.push('One or more secrets in this diff were redacted before display.');
  }
  if (isTruncated) {
    reasons.push(
      `This diff was truncated to ${formatBytes(meta?.displayedBytes ?? 0)} of ${formatBytes(meta?.originalBytes ?? 0)}.`
    );
  }
  if (isSummaryOnly) {
    reasons.push('Only a summary is available; the full line-by-line diff could not be computed.');
  }
  if (isUnavailable) {
    reasons.push('No diff content is available to inspect for this action.');
  }
  if (!meta) {
    reasons.push('Diff completeness metadata is missing for this approval request.');
  } else if (!meta.isFullDiff && !isRedacted && !isTruncated && !isSummaryOnly && !isUnavailable) {
    reasons.push('This preview is not marked as a complete diff.');
  }
  if (meta?.reason) {
    const lower = meta.reason.toLowerCase();
    const duplicatesRedacted = isRedacted && lower.includes('redact');
    const duplicatesTruncated = isTruncated && lower.includes('truncat');
    if (!duplicatesRedacted && !duplicatesTruncated && !reasons.some((r) => r.includes(meta.reason!))) {
      reasons.push(meta.reason);
    }
  }

  const requiresExtraConfirmation = !isFullDiff || reasons.length > 0;

  let badgeLabel = meta?.format === 'command' ? 'Full command preview' : 'Full diff';
  if (isUnavailable) {
    badgeLabel = meta?.format === 'command' ? 'Preview unavailable' : 'Diff unavailable';
  } else if (isRedacted && isTruncated) {
    badgeLabel = 'Redacted and truncated';
  } else if (isRedacted) {
    badgeLabel = 'Redacted';
  } else if (isTruncated) {
    badgeLabel = 'Truncated';
  } else if (isSummaryOnly) {
    badgeLabel = 'Summary only';
  } else if (!isFullDiff) {
    badgeLabel = meta?.format === 'command' ? 'Incomplete preview' : 'Incomplete diff';
  }

  return {
    requiresExtraConfirmation,
    reasons,
    badgeLabel,
    isRedacted,
    isTruncated,
    isUnavailable,
    isSummaryOnly,
    isFullDiff,
  };
}

/**
 * Parses a unified diff string into plain-text line descriptors with line numbers.
 * Never produces HTML; every line's text is rendered as a React text node.
 */
export function parseDiffLines(diffText: string): ParsedDiffLine[] {
  const lines = diffText.split(/\r?\n/);
  const result: ParsedDiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('@@')) {
      const match = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/.exec(line);
      if (match) {
        oldLine = Number(match[1]);
        newLine = Number(match[2]);
        inHunk = true;
      }
      result.push({ key: `l-${i}`, kind: 'hunk', text: line, oldLine: null, newLine: null });
    } else if (
      !inHunk &&
      (line.startsWith('--- ') ||
        line.startsWith('+++ ') ||
        line.startsWith('diff --git ') ||
        line.startsWith('index ') ||
        line.startsWith('new file mode '))
    ) {
      result.push({ key: `l-${i}`, kind: 'meta', text: line, oldLine: null, newLine: null });
    } else if (inHunk && line.startsWith('+') && !line.startsWith('+++')) {
      result.push({ key: `l-${i}`, kind: 'add', text: line, oldLine: null, newLine: newLine });
      newLine += 1;
    } else if (inHunk && line.startsWith('-') && !line.startsWith('---')) {
      result.push({ key: `l-${i}`, kind: 'del', text: line, oldLine: oldLine, newLine: null });
      oldLine += 1;
    } else if (inHunk && line.startsWith('\\')) {
      result.push({ key: `l-${i}`, kind: 'meta', text: line, oldLine: null, newLine: null });
    } else if (inHunk) {
      result.push({ key: `l-${i}`, kind: 'context', text: line, oldLine: oldLine, newLine: newLine });
      oldLine += 1;
      newLine += 1;
    } else {
      result.push({ key: `l-${i}`, kind: 'context', text: line, oldLine: null, newLine: null });
    }
  }

  return result;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatTokenCount(value: number | undefined | null): string {
  const num = typeof value === 'number' && Number.isFinite(value) ? value : 0;
  return num.toLocaleString('en-US');
}

export function safeJsonPretty(value: unknown): string {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return '';
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2);
    } catch {
      return value;
    }
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function formatShortTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const normalized = iso.includes('T') ? iso : `${iso.replace(' ', 'T')}Z`;
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function isTerminalTaskState(state: AgentState): boolean {
  return (
    state === 'completed' ||
    state === 'completed_with_warnings' ||
    state === 'partially_completed' ||
    state === 'failed' ||
    state === 'cancelled'
  );
}

export function getTaskStateStyle(state: AgentState): { label: string; textClass: string; isActive: boolean } {
  switch (state) {
    case 'completed':
      return { label: 'Completed', textClass: 'text-emerald-400', isActive: false };
    case 'completed_with_warnings':
      return { label: 'Completed with warnings', textClass: 'text-amber-300', isActive: false };
    case 'partially_completed':
      return { label: 'Partially completed', textClass: 'text-amber-400', isActive: false };
    case 'failed':
      return { label: 'Failed', textClass: 'text-rose-400', isActive: false };
    case 'cancelled':
      return { label: 'Cancelled', textClass: 'text-slate-400', isActive: false };
    case 'awaiting_approval':
      return { label: 'Awaiting approval', textClass: 'text-amber-300', isActive: false };
    case 'paused_recovery':
      return { label: 'Paused for recovery', textClass: 'text-amber-400', isActive: false };
    case 'planning':
      return { label: 'Planning', textClass: 'text-sky-300', isActive: true };
    case 'executing':
      return { label: 'Executing', textClass: 'text-sky-400', isActive: true };
    case 'validating':
    case 'verifying':
      return { label: 'Validating', textClass: 'text-sky-300', isActive: true };
    case 'debugging':
      return { label: 'Debugging', textClass: 'text-amber-300', isActive: true };
    case 'pending':
    default:
      return { label: 'Pending', textClass: 'text-slate-300', isActive: false };
  }
}

export function buildAuthHeaders(token: string, extra?: Record<string, string>): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    ...extra,
  };
}

/**
 * Verifies a given secret token does not appear in browser storage, cookies, or URL strings.
 * Used by tests and defensive checks.
 */
export function tokenLeakDetected(
  token: string,
  env: {
    href?: string;
    search?: string;
    hash?: string;
    cookie?: string;
    localStorageEntries?: Array<[string, string]>;
    sessionStorageEntries?: Array<[string, string]>;
  }
): string | null {
  if (!token) return null;
  if (env.href && env.href.includes(token)) return 'window.location.href';
  if (env.search && env.search.includes(token)) return 'window.location.search';
  if (env.hash && env.hash.includes(token)) return 'window.location.hash';
  if (env.cookie && env.cookie.includes(token)) return 'document.cookie';
  if (env.localStorageEntries?.some(([k, v]) => k.includes(token) || v.includes(token))) {
    return 'localStorage';
  }
  if (env.sessionStorageEntries?.some(([k, v]) => k.includes(token) || v.includes(token))) {
    return 'sessionStorage';
  }
  return null;
}
