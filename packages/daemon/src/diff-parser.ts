import type { DiffFile, DiffHunk } from './types.ts';

const ESCAPES: Record<string, string> = {
  a: '\x07',
  b: '\b',
  t: '\t',
  n: '\n',
  v: '\v',
  f: '\f',
  r: '\r',
  '"': '"',
  '\\': '\\',
};

/** Undo git's C-style quoting. With core.quotePath=false, only ASCII characters are escaped. */
function unquote(path: string): string {
  if (!path.startsWith('"')) return path;
  return path
    .slice(1, -1)
    .replace(/\\([0-7]{3}|.)/g, (_, code: string) => ESCAPES[code] ?? String.fromCharCode(parseInt(code, 8)));
}

/**
 * Parse the output of `git diff --numstat -p --no-renames --src-prefix=a/ --dst-prefix=b/`.
 *
 * The numstat block names every file. A file whose patch does not fit in `maxPatchLength`
 * characters is `omitted`, also when only its end is missing.
 */
export function parseDiff(output: string, maxPatchLength = Infinity): DiffFile[] {
  // git quotes a path with a line break, so the first blank line always ends the numstat block.
  const blank = output.indexOf('\n\n');
  const numstat = blank === -1 ? output : output.slice(0, blank);
  const patch = blank === -1 ? '' : output.slice(blank + 2);

  const files = new Map<string, DiffFile>();
  for (const line of numstat.split('\n')) {
    const [, added, deleted, quotedPath] = line.match(/^(\d+|-)\t(\d+|-)\t(.+)$/s) ?? [];
    if (!quotedPath) continue;
    const path = unquote(quotedPath);
    const binary = added === '-';
    files.set(path, {
      path,
      status: 'modified',
      additions: binary ? 0 : Number(added),
      deletions: binary ? 0 : Number(deleted),
      binary,
      hunks: [],
    });
  }

  const parsed = new Set<DiffFile>();
  let file: DiffFile | undefined;
  let hunk: DiffHunk | undefined;
  let changesType = false;
  for (const line of patch.slice(0, maxPatchLength).replace(/\n$/, '').split('\n')) {
    // Hunk lines always have a prefix, so this can only be the start of a file.
    if (line.startsWith('diff --git ')) {
      // Without renames, both halves name the same path: `a/<path> b/<path>`.
      const names = line.slice('diff --git '.length);
      file = files.get(unquote(names.slice(0, (names.length - 1) / 2)).slice(2));
      hunk = undefined;
      // A file that becomes a symlink, for example, is deleted and then added.
      changesType = file !== undefined && parsed.has(file);
      if (file) parsed.add(file);
      if (file && changesType) file.status = 'modified';
      continue;
    }
    if (!file) continue;

    const start = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (start) {
      hunk = { header: line, oldStart: Number(start[1]), newStart: Number(start[2]), lines: [] };
      file.hunks.push(hunk);
    } else if (hunk) {
      // Inside a hunk, `--- x` is the deleted line `-- x`. diff.suppressBlankEmpty drops the space.
      hunk.lines.push(line || ' ');
    } else if (!changesType) {
      if (line.startsWith('new file mode ') || line === '--- /dev/null') file.status = 'added';
      if (line.startsWith('deleted file mode ') || line === '+++ /dev/null') file.status = 'deleted';
    }
  }

  if (patch.length > maxPatchLength) {
    // The cut can fall anywhere, so the last file that was reached is incomplete.
    const omitted = [...files.values()].filter((each) => each === file || !parsed.has(each));
    for (const each of omitted) Object.assign(each, { status: 'modified', omitted: true, hunks: [] });
  }
  return [...files.values()];
}
