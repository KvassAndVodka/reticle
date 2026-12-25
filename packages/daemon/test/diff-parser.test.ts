import { describe, expect, it } from 'vitest';
import { parseDiff } from '../src/diff-parser.ts';

const NUMSTAT = `1\t2\tquery.sql
1\t0\tnew.txt
0\t1\told.txt
-\t-\timage.png
`;
const QUERY = `diff --git a/query.sql b/query.sql
index 1111111..2222222 100644
--- a/query.sql
+++ b/query.sql
@@ -1,3 +1,2 @@
--- sql
-diff --git a/x b/x
 select 1;
+++ sql
@@ -10 +9 @@ function name
 context
\\ No newline at end of file
`;
const NEW = `diff --git a/new.txt b/new.txt
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/new.txt
@@ -0,0 +1 @@
+hello
`;
const REST = `diff --git a/old.txt b/old.txt
deleted file mode 100644
index 4444444..0000000
--- a/old.txt
+++ /dev/null
@@ -1 +0,0 @@
-bye
diff --git a/image.png b/image.png
index 5555555..6666666 100644
Binary files a/image.png and b/image.png differ
`;

describe('parseDiff', () => {
  it('parses added, modified, deleted and binary files', () => {
    const files = parseDiff(`${NUMSTAT}\n${QUERY}${NEW}${REST}`);
    expect(files).toEqual([
      {
        path: 'query.sql',
        status: 'modified',
        additions: 1,
        deletions: 2,
        binary: false,
        hunks: [
          {
            header: '@@ -1,3 +1,2 @@',
            oldStart: 1,
            newStart: 1,
            // The deleted SQL comment `-- sql` is not a file header.
            lines: ['--- sql', '-diff --git a/x b/x', ' select 1;', '+++ sql'],
          },
          {
            header: '@@ -10 +9 @@ function name',
            oldStart: 10,
            newStart: 9,
            lines: [' context', '\\ No newline at end of file'],
          },
        ],
      },
      expect.objectContaining({ path: 'new.txt', status: 'added', additions: 1, deletions: 0 }),
      expect.objectContaining({ path: 'old.txt', status: 'deleted', additions: 0, deletions: 1 }),
      { path: 'image.png', status: 'modified', additions: 0, deletions: 0, binary: true, hunks: [] },
    ]);
    expect(files[1].hunks).toEqual([{ header: '@@ -0,0 +1 @@', oldStart: 0, newStart: 1, lines: ['+hello'] }]);
  });

  it('returns nothing for an empty diff', () => {
    expect(parseDiff('')).toEqual([]);
  });

  it('lists every file and omits those past the size limit, the one it cuts included', () => {
    const files = parseDiff(`${NUMSTAT}\n${QUERY}${NEW}${REST}`, QUERY.length + NEW.length - 3);
    expect(files.map(({ path, omitted, hunks }) => [path, omitted, hunks.length])).toEqual([
      ['query.sql', undefined, 2],
      ['new.txt', true, 0],
      ['old.txt', true, 0],
      ['image.png', true, 0],
    ]);
    expect(files[1]).toMatchObject({ status: 'modified', additions: 1 });
  });
});
