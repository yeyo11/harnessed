import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { actionPinProblem, checkWorkflow } from '../validate/ci.js';
import { Issues } from '../validate/issues.js';

const root = new URL('../../', import.meta.url);
const read = (path: string): Promise<string> => readFile(new URL(path, root), 'utf8');

type Step = { uses?: string; run?: string; env?: Record<string, string> };

describe('the scheduled workflow a harness installs', () => {
  it('passes validate once the release is filled in, and not before', async () => {
    const template = await read('action/workflow/harnessed-updates.yml');
    const filled = template
      .replaceAll('RELEASE_COMMIT_SHA', '0123456789abcdef0123456789abcdef01234567')
      .replaceAll('RELEASE_VERSION', '1.0.0');
    const workflow = parse(filled) as { jobs: Record<string, { steps: Step[] }> };
    const uses = Object.values(workflow.jobs).flatMap((job) =>
      job.steps.flatMap((step) => (step.uses === undefined ? [] : [step.uses])),
    );
    const issues = new Issues();
    checkWorkflow(
      '.github/workflows/harnessed-updates.yml',
      filled,
      {
        file: '.github/workflows/harnessed-updates.yml',
        permissions: { contents: 'write', 'pull-requests': 'write' },
        secrets: [],
        actions: uses,
      },
      issues,
    );
    expect(issues.errors).toEqual([]);
    expect(uses.map(actionPinProblem)).toEqual([undefined, undefined]);
    expect(actionPinProblem('yeyo11/harnessed/action@RELEASE_COMMIT_SHA')).toBeDefined();
  });
});

describe('the action', () => {
  it('pins what it uses and passes inputs as variables, never into the script', async () => {
    const action = parse(await read('action/action.yml')) as {
      runs: { using: string; steps: Step[] };
    };
    expect(action.runs.using).toBe('composite');
    for (const step of action.runs.steps) {
      if (step.uses !== undefined) expect(actionPinProblem(step.uses)).toBeUndefined();
      if (step.run !== undefined) expect(step.run).not.toContain('${{');
    }
    const script = await read('action/run.sh');
    expect(script).toContain('update --pr');
    expect(script).not.toContain('${{');
  });
});

describe('the GitLab template', () => {
  it('runs on a schedule only, with the token in the environment', async () => {
    const template = parse(await read('templates/gitlab-ci/harnessed-updates.yml')) as Record<
      string,
      { rules?: { if: string }[]; script?: string[] }
    >;
    const job = template['harnessed-updates'];
    expect(job?.rules?.[0]?.if).toContain('$CI_PIPELINE_SOURCE == "schedule"');
    expect(job?.script?.join('\n')).toContain('harnessed update --pr');
  });
});
