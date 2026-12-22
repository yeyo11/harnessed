import { existsSync } from 'node:fs';
import { chmod, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cleanup, commitAll, isolateGit, newRepo, temp } from '../ops/test-support/fixtures.js';
import { DIFF_SAFETY, git, gitText } from './git.js';
import { addWorktree, commitWorktree, freeBranchName, headCommit, removeWorktree } from './repo.js';
import { readTree, treeAt, unifiedDiff } from './tree.js';

beforeAll(isolateGit);
afterAll(cleanup);

describe('git safety', () => {
  it('runs no textconv and no external diff on the diffs it prints', async () => {
    const repo = await newRepo({ 'a.txt': 'one\n', '.gitattributes': '*.txt diff=evil\n' });
    const marker = join(await temp(), 'ran');
    const script = join(await temp(), 'conv.sh');
    await writeFile(script, `#!/bin/sh\necho ran >> "${marker}"\ncat "$1"\n`);
    await chmod(script, 0o755);
    await git(['config', 'diff.evil.textconv', script], { cwd: repo });
    await git(['config', 'diff.external', script], { cwd: repo });
    await writeFile(join(repo, 'a.txt'), 'two\n');
    await commitAll(repo, 'change');
    await git(['log', '-p', ...DIFF_SAFETY, '-1'], { cwd: repo });
    await git(['diff', ...DIFF_SAFETY, 'HEAD~1', 'HEAD'], { cwd: repo });
    expect(existsSync(marker)).toBe(false);
    // The trap is armed: without the flags git runs it.
    await git(['log', '-p', '-1'], { cwd: repo });
    expect(existsSync(marker)).toBe(true);
  });

  it('drops GIT_DIR and the like that a calling hook may have set', async () => {
    const repo = await newRepo({ 'a.txt': 'one\n' });
    const other = await newRepo({ 'b.txt': 'two\n' });
    process.env.GIT_DIR = join(other, '.git');
    try {
      expect(await gitText(['ls-files'], { cwd: repo })).toBe('a.txt');
    } finally {
      delete process.env.GIT_DIR;
    }
  });
});

describe('worktrees and commits', () => {
  it('commits in a detached worktree onto a new branch, then cleans up', async () => {
    const repo = await newRepo({ 'a.txt': 'one\n' });
    const head = (await headCommit(repo)) as string;
    const worktree = await addWorktree(repo, head);
    await writeFile(join(worktree.dir, 'b.txt'), 'two\n');
    const branch = await freeBranchName(repo, 'harnessed/test');
    const committed = await commitWorktree(worktree, branch, 'chore: test\n');
    await removeWorktree(worktree);
    expect(existsSync(worktree.dir)).toBe(false);
    expect(committed.stat).toContain('b.txt');
    expect(await gitText(['rev-parse', branch], { cwd: repo })).toBe(committed.commit);
    expect(await freeBranchName(repo, 'harnessed/test')).toBe('harnessed/test-2');
    expect(await headCommit(repo)).toBe(head);
  });

  it('has no HEAD in a repository without commits', async () => {
    const dir = await temp();
    await git(['init', '--quiet'], { cwd: dir });
    expect(await headCommit(dir)).toBeUndefined();
  });
});

describe('reading trees', () => {
  it('reads bytes and executable bits, and records links without following them', async () => {
    const repo = await newRepo({ 'h/a.txt': 'one\n', 'h/run.sh': '#!/bin/sh\n' });
    await chmod(join(repo, 'h/run.sh'), 0o755);
    await symlink('/etc/passwd', join(repo, 'h/link'));
    const commit = await commitAll(repo, 'tree');
    const tree = (await treeAt(repo, commit, 'h')) as string;
    const files = await readTree(repo, tree);
    expect([...files.keys()].sort()).toEqual(['a.txt', 'link', 'run.sh']);
    expect(Buffer.from(files.get('a.txt')?.bytes ?? []).toString()).toBe('one\n');
    expect(files.get('run.sh')?.executable).toBe(true);
    expect(files.get('link')).toEqual({
      bytes: new Uint8Array(),
      executable: false,
      symlink: true,
    });
    expect(await treeAt(repo, commit, 'h/a.txt')).toBeUndefined();
  });

  it('makes a unified diff labelled with the repository path', async () => {
    const enc = (text: string) => new TextEncoder().encode(text);
    expect(await unifiedDiff('docs/a.md', enc('one\ntwo\n'), enc('one\nthree\n'))).toBe(
      '--- a/docs/a.md\n+++ b/docs/a.md\n@@ -1,2 +1,2 @@\n one\n-two\n+three\n',
    );
    expect(await unifiedDiff('new.md', undefined, enc('x\n'))).toContain(
      '--- /dev/null\n+++ b/new.md',
    );
    expect(await unifiedDiff('same.md', enc('x\n'), enc('x\n'))).toBe('');
  });
});
