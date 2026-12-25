import { memo, useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { DaemonClient, DiffFile, DiffHunk, SessionDiff } from './daemon-client';
import { visible } from './visible';

/** Part of a diff that goes to the Harness with the next prompt. */
export interface Attachment {
  path: string;
  /** What the user picked: `12`, `12-20`, or `12 (old)` for lines that are only in the old file. */
  lines: string;
  /** The `@@` header and the lines around what the user picked. */
  hunk: string;
  comment?: string;
}

const MAX_EXCERPT_LINES = 80;
const COLLAPSE_ABOVE_LINES = 500;

interface NumberedLine {
  text: string;
  oldLine?: number;
  newLine?: number;
}

function numberLines({ lines, oldStart, newStart }: DiffHunk): NumberedLine[] {
  let oldLine = oldStart;
  let newLine = newStart;
  return lines.map((text) => {
    if (text.startsWith('+')) return { text, newLine: newLine++ };
    if (text.startsWith('-')) return { text, oldLine: oldLine++ };
    // "\ No newline at end of file"
    if (text.startsWith('\\')) return { text };
    return { text, oldLine: oldLine++, newLine: newLine++ };
  });
}

/** `first,count`, as in a hunk header. */
const rangeOf = (numbers: number[]) => `${numbers[0] ?? 0},${numbers.length}`;

/** The attachment for a line of a hunk or, without `index`, for the hunk from its first line. */
function excerpt(path: string, hunk: DiffHunk, numbered: NumberedLine[], index?: number): Attachment {
  const latestStart = Math.max(0, numbered.length - MAX_EXCERPT_LINES);
  const start = Math.min(latestStart, Math.max(0, (index ?? 0) - MAX_EXCERPT_LINES / 2));
  const shown = numbered.slice(start, start + MAX_EXCERPT_LINES);
  const oldLines = shown.flatMap(({ oldLine }) => oldLine ?? []);
  const newLines = shown.flatMap(({ newLine }) => newLine ?? []);
  const header =
    shown.length === numbered.length ? hunk.header : `@@ -${rangeOf(oldLines)} +${rangeOf(newLines)} @@`;

  const picked = index === undefined ? shown : [numbered[index]];
  const pickedNew = picked.flatMap(({ newLine }) => newLine ?? []);
  const numbers = pickedNew.length > 0 ? pickedNew : picked.flatMap(({ oldLine }) => oldLine ?? []);
  const [first, last] = [numbers[0], numbers.at(-1)];
  const lines = (first === last ? `${first}` : `${first}-${last}`) + (pickedNew.length > 0 ? '' : ' (old)');
  return { path, lines, hunk: [header, ...shown.map(({ text }) => text)].join('\n') };
}

/** By prefix. Any other line is context. */
const LINE_KINDS: Record<string, string> = { '+': 'added', '-': 'deleted', '\\': 'note' };

function CommentForm({
  label,
  canSubmit,
  onOpen,
  onSubmit,
  onCancel,
}: {
  label: string;
  /** False when a Plan arrived after the form opened. The text stays. */
  canSubmit: boolean;
  /** Called with 1 when the form appears and with -1 when it goes away, for any reason. */
  onOpen: (change: 1 | -1) => void;
  onSubmit: (comment: string) => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState('');
  useEffect(() => {
    onOpen(1);
    return () => onOpen(-1);
  }, [onOpen]);

  return (
    <form
      className="diff-comment"
      onSubmit={(e) => {
        e.preventDefault();
        if (canSubmit && text.trim()) onSubmit(text);
      }}
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return;
        // Escape on the window interrupts the Session.
        e.stopPropagation();
        if (!e.nativeEvent.isComposing) onCancel();
      }}
    >
      <input
        autoFocus
        aria-label={label}
        placeholder="Comment on this line..."
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      <button type="submit" disabled={!canSubmit || !text.trim()}>
        Add comment
      </button>
      <button type="button" onClick={onCancel}>
        Cancel
      </button>
    </form>
  );
}

interface HunkProps {
  path: string;
  hunk: DiffHunk;
  canAttach: boolean;
  onAttach: (attachment: Attachment) => void;
  onCommentOpen: (change: 1 | -1) => void;
}

const Hunk = memo(function Hunk({ path, hunk, canAttach, onAttach, onCommentOpen }: HunkProps) {
  const [commentingOn, setCommentingOn] = useState<number[]>([]);
  const rows = useRef<(HTMLElement | null)[]>([]);
  const numbered = numberLines(hunk);

  const explain = (index?: number) => {
    if (canAttach) onAttach(excerpt(path, hunk, numbered, index));
  };
  const handleClick = (index?: number) => {
    // The end of a drag that selects text to copy is a click too.
    if (getSelection()?.isCollapsed !== false) explain(index);
  };
  const openComment = (index: number) => {
    if (canAttach) setCommentingOn((open) => (open.includes(index) ? open : [...open, index]));
  };
  const closeComment = (index: number) => {
    setCommentingOn((open) => open.filter((each) => each !== index));
    rows.current[index]?.focus();
  };
  const handleKeyDown = (e: KeyboardEvent, index?: number) => {
    if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
    const isComment = e.key === 'c' && index !== undefined;
    if (e.key !== 'Enter' && !isComment) return;
    // The focus moves to an input now, and this key must not act there.
    e.preventDefault();
    if (isComment) openComment(index);
    else explain(index);
  };

  return (
    <div className="diff-hunk">
      <div
        role="button"
        className="diff-hunk-header"
        data-diff-row
        tabIndex={0}
        aria-disabled={!canAttach}
        onClick={() => handleClick()}
        onKeyDown={(e) => handleKeyDown(e)}
      >
        {visible(hunk.header)}
      </div>
      {numbered.map(({ text, oldLine, newLine }, index) => {
        const kind = LINE_KINDS[text[0]] ?? 'context';
        if (kind === 'note') {
          return (
            <div key={index} className="diff-line diff-note">
              <span className="diff-text">{visible(text)}</span>
            </div>
          );
        }
        const name = newLine === undefined ? `old line ${oldLine}` : `line ${newLine}`;
        return (
          <div key={index}>
            <div className={`diff-line diff-${kind}`}>
              <button
                type="button"
                className="diff-add"
                // The keyboard opens a comment with "c" on the line itself.
                tabIndex={-1}
                aria-label={`Comment on ${name}`}
                disabled={!canAttach}
                onClick={() => openComment(index)}
              >
                +
              </button>
              <span className="diff-number">{oldLine}</span>
              <span className="diff-number">{newLine}</span>
              <div
                ref={(row) => {
                  rows.current[index] = row;
                }}
                role="button"
                className="diff-text"
                data-diff-row
                tabIndex={-1}
                aria-disabled={!canAttach}
                aria-keyshortcuts="Enter c"
                onClick={() => handleClick(index)}
                onKeyDown={(e) => handleKeyDown(e, index)}
              >
                {visible(text)}
              </div>
            </div>
            {commentingOn.includes(index) && (
              <CommentForm
                label={`Comment on ${visible(path)} ${name}`}
                canSubmit={canAttach}
                onOpen={onCommentOpen}
                onSubmit={(comment) => {
                  onAttach({ ...excerpt(path, hunk, numbered, index), comment });
                  closeComment(index);
                }}
                onCancel={() => closeComment(index)}
              />
            )}
          </div>
        );
      })}
    </div>
  );
});

type FileProps = Pick<HunkProps, 'canAttach' | 'onAttach' | 'onCommentOpen'> & {
  file: DiffFile;
  /** Names of the other Sessions that changed this file. */
  changedBy: string[];
};

function FileDiff({ file, changedBy, ...hunkProps }: FileProps) {
  const { path, status, additions, deletions, binary, omitted, hunks } = file;
  const [expanded, setExpanded] = useState<boolean>();
  const lineCount = hunks.reduce((count, { lines }) => count + lines.length, 0);
  const isLong = lineCount > COLLAPSE_ABOVE_LINES;
  const isOpen = expanded ?? !isLong;

  return (
    <section className="diff-file" aria-label={visible(path)}>
      <header>
        <h3>{visible(path)}</h3>
        {/* The daemon does not know the status of an omitted file. */}
        {!omitted && <span className="meta">{status}</span>}
        {!binary && (
          <span className="meta">
            +{additions} −{deletions}
          </span>
        )}
        {isLong && (
          <button type="button" aria-expanded={isOpen} onClick={() => setExpanded(!isOpen)}>
            {isOpen ? 'Collapse' : `Show ${lineCount} lines`}
          </button>
        )}
      </header>
      {changedBy.length > 0 && (
        <p className="diff-warning">Also changed by {changedBy.map(visible).join(', ')}</p>
      )}
      {binary ? (
        <p className="meta">Binary file, or larger than 1 MB. Contents not shown.</p>
      ) : omitted ? (
        <p className="meta">Not shown, because all changes together are too large.</p>
      ) : hunks.length === 0 ? (
        <p className="meta">No changed lines. The file is empty, or only its mode changed.</p>
      ) : (
        isOpen && hunks.map((hunk, index) => <Hunk key={index} path={path} hunk={hunk} {...hunkProps} />)
      )}
    </section>
  );
}

function PathWarning({ paths, children }: { paths: string[]; children: ReactNode }) {
  if (paths.length === 0) return null;
  return (
    <div className="diff-warning">
      <p>{children}</p>
      <ul>
        {paths.map((path) => (
          <li key={path}>{visible(path)}</li>
        ))}
      </ul>
    </div>
  );
}

const shellQuote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/** Move between hunks and lines, which are not all tab stops. */
function handleArrowKeys(e: KeyboardEvent<HTMLElement>) {
  if ((e.key !== 'ArrowDown' && e.key !== 'ArrowUp') || e.altKey) return;
  const rows = [...e.currentTarget.querySelectorAll<HTMLElement>('[data-diff-row]')];
  const index = rows.indexOf(e.target as HTMLElement);
  if (index === -1) return;
  e.preventDefault();
  rows[index + (e.key === 'ArrowDown' ? 1 : -1)]?.focus();
}

/**
 * What a Session changed since it started. Render with the Session's id as `key`.
 *
 * Paths and lines come from a Harness: show them as plain text. Memoized: the app renders on
 * every keystroke and output chunk, and a diff can have thousands of lines.
 */
export const DiffView = memo(function DiffView({
  client,
  sessionId,
  worktreePath,
  isReady,
  turnsEnded,
  canAttach,
  onAttach,
}: {
  client: DaemonClient;
  sessionId: string;
  worktreePath: string;
  /** False while the Session is initializing: there is nothing to load yet. */
  isReady: boolean;
  /** Loads the diff again when it changes. */
  turnsEnded: number;
  canAttach: boolean;
  onAttach: (attachment: Attachment) => void;
}) {
  const [latest, setLatest] = useState<SessionDiff>();
  const [diff, setDiff] = useState<SessionDiff>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [openComments, setOpenComments] = useState(0);
  const lastRequest = useRef(0);

  // New lines would take the place of the line that the user comments on.
  if (openComments === 0 && diff !== latest) setDiff(latest);

  const load = useCallback(async () => {
    const request = ++lastRequest.current;
    setLoading(true);
    try {
      const loaded = await client.getSessionDiff(sessionId);
      if (request !== lastRequest.current) return;
      setLatest(loaded);
      setError(null);
    } catch (err) {
      if (request !== lastRequest.current) return;
      setError(err instanceof Error ? err.message : 'Failed to load changes');
    }
    setLoading(false);
  }, [client, sessionId]);

  useEffect(() => {
    if (isReady) void load();
  }, [load, isReady, turnsEnded]);

  const handleCommentOpen = useCallback((change: 1 | -1) => setOpenComments((count) => count + change), []);

  const changedBy = new Map(diff?.conflicts.map(({ path, sessions }) => [path, sessions.map(({ name }) => name)]));
  const paths = new Set(diff?.files.map(({ path }) => path));
  const count = diff?.files.length ?? 0;
  const isEmpty = diff && count + diff.withheld.length + diff.stagedDiffers.length === 0;

  return (
    <section className="diff" aria-label="Changes" onKeyDown={handleArrowKeys}>
      <div className="diff-toolbar">
        <p className="meta" role="status">
          {loading
            ? 'Loading changes…'
            : diff && `${count} ${count === 1 ? 'file' : 'files'} changed since ${diff.baseCommit.slice(0, 7)}`}
        </p>
        <button type="button" disabled={!isReady} onClick={() => void load()}>
          Refresh
        </button>
      </div>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {diff !== latest && <p className="diff-warning">Newer changes appear when you finish your comment.</p>}
      {diff && (
        <>
          {diff.unchecked.length > 0 && (
            <p className="diff-warning">
              Could not check for conflicts with {diff.unchecked.map(visible).join(', ')}.
            </p>
          )}
          {/* These have no file below that could show the warning. */}
          {diff.conflicts
            .filter(({ path }) => !paths.has(path))
            .map(({ path }) => (
              <p key={path} className="diff-warning">
                {visible(path)}: also changed by {changedBy.get(path)!.map(visible).join(', ')}
              </p>
            ))}
          <PathWarning paths={diff.stagedDiffers}>
            The staged version is not what is on disk. A commit records the staged version; this view shows
            the files on disk.
          </PathWarning>
          <PathWarning paths={diff.withheld}>
            Changed, but contents not shown (.env files, nested repositories, unreadable names):
          </PathWarning>
          {diff.files.some(({ omitted }) => omitted) && (
            <div className="diff-warning">
              <p>Some files are too large to show here. See tracked files in a terminal:</p>
              <pre>{visible(`git -C ${shellQuote(worktreePath)} diff ${diff.baseCommit}`)}</pre>
            </div>
          )}
          {isEmpty && <p className="meta">No changes since this Session started.</p>}
          {diff.files.map((file) => (
            <FileDiff
              key={file.path}
              file={file}
              changedBy={changedBy.get(file.path) ?? []}
              canAttach={canAttach}
              onAttach={onAttach}
              onCommentOpen={handleCommentOpen}
            />
          ))}
        </>
      )}
    </section>
  );
});
