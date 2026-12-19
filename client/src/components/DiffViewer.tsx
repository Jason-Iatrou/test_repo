import { useMemo } from 'react';
import { parseDiffLines } from '../lib/security';

interface DiffViewerProps {
  diffText: string | null;
  emptyMessage?: string;
}

/**
 * Renders unified diffs strictly as plain-text React text nodes.
 * HTML, script tags, and control markup inside files or diffs are always shown verbatim.
 */
export function DiffViewer({ diffText, emptyMessage = 'No diff content available.' }: DiffViewerProps) {
  const lines = useMemo(() => (diffText ? parseDiffLines(diffText) : []), [diffText]);

  if (!diffText) {
    return (
      <div className="rounded-md border border-slate-800 bg-slate-950 px-4 py-6 text-sm text-slate-400 font-mono">
        {emptyMessage}
      </div>
    );
  }

  return (
    <div
      className="rounded-md border border-slate-800 bg-[#070a10] overflow-x-auto max-h-[380px] overflow-y-auto"
      data-testid="diff-viewer"
    >
      <table className="w-full border-collapse font-mono text-xs leading-5 tabular-nums">
        <tbody>
          {lines.map((line) => {
            let rowClass = 'text-slate-300';
            let gutterClass = 'text-slate-600 select-none';
            if (line.kind === 'add') {
              rowClass = 'bg-emerald-950/45 text-emerald-200';
              gutterClass = 'text-emerald-500/70 bg-emerald-950/30 select-none';
            } else if (line.kind === 'del') {
              rowClass = 'bg-rose-950/45 text-rose-200';
              gutterClass = 'text-rose-400/70 bg-rose-950/30 select-none';
            } else if (line.kind === 'hunk') {
              rowClass = 'bg-sky-950/40 text-sky-300';
              gutterClass = 'text-sky-500/60 bg-sky-950/25 select-none';
            } else if (line.kind === 'meta') {
              rowClass = 'bg-slate-900/70 text-slate-400 font-medium';
              gutterClass = 'text-slate-600 bg-slate-900/50 select-none';
            }

            return (
              <tr key={line.key} className={rowClass}>
                <td className={`w-12 px-2 py-0 text-right align-top border-r border-slate-800/70 ${gutterClass}`}>
                  {line.oldLine ?? ''}
                </td>
                <td className={`w-12 px-2 py-0 text-right align-top border-r border-slate-800/70 ${gutterClass}`}>
                  {line.newLine ?? ''}
                </td>
                <td className="px-3 py-0 whitespace-pre align-top">{line.text === '' ? ' ' : line.text}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
