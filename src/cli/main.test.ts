import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from './main.js';

describe('cli', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('prints help with no arguments', () => {
    const out = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    expect(main([])).toBe(0);
    expect(String(out.mock.calls[0]?.[0])).toContain('Usage: harnessed <command>');
  });

  it('prints the package version', () => {
    const out = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    expect(main(['--version'])).toBe(0);
    expect(String(out.mock.calls[0]?.[0])).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('refuses an unknown command in plain English', () => {
    const err = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    expect(main(['frobnicate'])).toBe(2);
    expect(String(err.mock.calls[0]?.[0])).toContain('unknown command "frobnicate"');
  });
});
