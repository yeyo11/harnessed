import { describe, expect, it } from 'vitest';
import { mergeFile, mergeText } from './merge-file.js';

const lines = (...items: string[]) => `${items.join('\n')}\n`;
const bytes = (text: string) => Buffer.from(text, 'utf8');

describe('mergeText', () => {
  it('merges changes to different lines', async () => {
    const base = lines('a', 'b', 'c', 'd', 'e');
    const current = lines('a', 'B (yours)', 'c', 'd', 'e');
    const next = lines('a', 'b', 'c', 'd', 'E (harness)');
    const result = await mergeText(base, current, next);
    expect(result).toEqual({
      clean: true,
      text: lines('a', 'B (yours)', 'c', 'd', 'E (harness)'),
      conflicts: 0,
    });
  });

  it('reports a conflict with markers when both sides change the same line', async () => {
    const result = await mergeText(
      lines('a', 'b', 'c'),
      lines('a', 'mine', 'c'),
      lines('a', 'theirs', 'c'),
    );
    expect(result.clean).toBe(false);
    expect(result.conflicts).toBe(1);
    expect(result.text).toBe(
      lines('a', '<<<<<<< yours', 'mine', '=======', 'theirs', '>>>>>>> harness', 'c'),
    );
  });

  it('uses the labels it is given', async () => {
    const result = await mergeText('a\n', 'b\n', 'c\n', {
      labels: { current: 'apps/web/AGENTS.md', next: 'public/react-vite 1.3.0' },
    });
    expect(result.text).toContain('<<<<<<< apps/web/AGENTS.md');
    expect(result.text).toContain('>>>>>>> public/react-vite 1.3.0');
  });

  it('decides the trivial cases without git', async () => {
    const result = await mergeText('a\n', 'b\n', 'c\n', { git: '/nonexistent/git' }).catch(
      (error: unknown) => error,
    );
    expect(result).toBeInstanceOf(Error);
    expect(await mergeText('a\n', 'a\n', 'c\n', { git: '/nonexistent/git' })).toMatchObject({
      clean: true,
      text: 'c\n',
    });
    expect(await mergeText('a\n', 'b\n', 'a\n', { git: '/nonexistent/git' })).toMatchObject({
      clean: true,
      text: 'b\n',
    });
  });

  it('keeps CRLF line ends and a missing final newline', async () => {
    const result = await mergeText('a\r\nb\r\nc', 'A\r\nb\r\nc', 'a\r\nb\r\nC');
    expect(result).toMatchObject({ clean: true, text: 'A\r\nb\r\nC' });
  });
});

describe('mergeFile', () => {
  it('never merges binary files line by line', async () => {
    const result = await mergeFile(bytes('a\0'), bytes('b\0'), bytes('c\0'));
    expect(result).toMatchObject({ clean: false, binary: true });
    expect(Buffer.from(result.content).toString()).toBe('b\0');
  });

  it('ignores git configuration that would change the markers', async () => {
    const previous = process.env.GIT_CONFIG_PARAMETERS;
    process.env.GIT_CONFIG_PARAMETERS = "'merge.conflictstyle'='diff3'";
    try {
      const result = await mergeText('a\n', 'b\n', 'c\n');
      expect(result.text).not.toContain('|||||||');
    } finally {
      if (previous === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
      else process.env.GIT_CONFIG_PARAMETERS = previous;
    }
  });
});
