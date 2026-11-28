import { describe, expect, it } from 'vitest';
import { detectAgent } from './agent.ts';
import {
  CI_NAMES,
  CI_VARIABLES,
  type CiName,
  detectCi,
  GENERIC_CI,
  GENERIC_CI_VARIABLES,
} from './ci.ts';
import { FIELDS } from './schema.ts';

describe('detectCi', () => {
  const table: readonly (readonly [Record<string, string>, CiName | undefined])[] = [
    [{}, undefined],
    [{ PATH: '/usr/bin', HOME: '/home/a', TERM_PROGRAM: 'vscode' }, undefined],
    // A bare `CI`: set to anything but empty, `0` or `false`, any case, spaces around ignored.
    [{ CI: 'true' }, 'generic'],
    [{ CI: '1' }, 'generic'],
    [{ CI: 'woodpecker' }, 'generic'],
    [{ CI: 'yes' }, 'generic'],
    [{ CI: 'TRUE' }, 'generic'],
    [{ CI: '' }, undefined],
    [{ CI: '   ' }, undefined],
    [{ CI: '0' }, undefined],
    [{ CI: ' 0 ' }, undefined],
    [{ CI: 'false' }, undefined],
    [{ CI: 'False' }, undefined],
    [{ CI: 'FALSE' }, undefined],
    [{ CI: '00' }, 'generic'],
    [{ CI: 'no' }, 'generic'],
    [{ CONTINUOUS_INTEGRATION: 'true' }, 'generic'],
    // A service's own variable names the service, the same rule.
    [{ GITHUB_ACTIONS: 'true' }, 'github_actions'],
    [{ GITLAB_CI: 'true' }, 'gitlab_ci'],
    [{ CIRCLECI: 'true' }, 'circleci'],
    [{ TRAVIS: 'true' }, 'travis_ci'],
    [{ BUILDKITE: 'true' }, 'buildkite'],
    [{ TF_BUILD: 'True' }, 'azure_pipelines'],
    [{ TEAMCITY_VERSION: '2025.07' }, 'teamcity'],
    [{ CODEBUILD_BUILD_ARN: 'arn:aws:codebuild:x' }, 'aws_codebuild'],
    [{ bamboo_planKey: 'PLAN' }, 'bamboo'],
    [{ GITHUB_ACTIONS: 'false' }, undefined],
    [{ GITHUB_ACTIONS: '' }, undefined],
    // A service's variable beside a bare `CI` names the service, whatever `CI` says: `CI=false`
    // set inside a job to quiet a build tool never unmarks it.
    [{ CI: 'true', GITHUB_ACTIONS: 'true' }, 'github_actions'],
    [{ CI: '1', CONTINUOUS_INTEGRATION: 'true', TRAVIS: 'true' }, 'travis_ci'],
    [{ CI: 'false', GITHUB_ACTIONS: 'true' }, 'github_actions'],
    [{ CI: '0', TF_BUILD: 'True' }, 'azure_pipelines'],
    // Two services' variables: the first in the list's order.
    [{ JENKINS_URL: 'https://ci.example/', BUILD_ID: '42', GITLAB_CI: 'true' }, 'gitlab_ci'],
    // Jenkins: its URL alone is also the Jenkins client's setting in a person's shell.
    [{ JENKINS_URL: 'https://ci.example/' }, undefined],
    [{ BUILD_ID: '42' }, undefined],
    [{ JENKINS_URL: 'https://ci.example/', BUILD_ID: '42' }, 'jenkins'],
    [{ JENKINS_URL: 'https://ci.example/', BUILD_ID: '0' }, undefined],
    [{ JENKINS_URL: 'https://ci.example/', CI: 'true' }, 'generic'],
    // Never a hosting platform's, a generic build number, or an agent harness's own variables.
    [{ VERCEL: '1' }, undefined],
    [{ NETLIFY: 'true' }, undefined],
    [{ RENDER: 'true' }, undefined],
    [{ BUILD_NUMBER: '7' }, undefined],
    [{ RUN_ID: '7' }, undefined],
    [{ CODEX_CI: '1' }, undefined],
    [{ CLAUDECODE: '1' }, undefined],
    [{ CURSOR_AGENT: '1' }, undefined],
  ];

  it.each(table)('%j is %s', (env, expected) => {
    expect(detectCi(env)).toBe(expected);
  });

  it("names a harness's bare `CI` generic, and the harness apart, so neither hides the other", () => {
    // Cursor's agent sets `CI=1` on the terminal commands it runs.
    const cursor = { CI: '1', CURSOR_AGENT: '1' };
    expect([detectCi(cursor), detectAgent(cursor)]).toEqual(['generic', 'cursor-cli']);
    // A Copilot cloud agent session runs inside GitHub Actions.
    const cloud = { CI: 'true', GITHUB_ACTIONS: 'true', COPILOT_AGENT_PROMPT: 'fix it' };
    expect([detectCi(cloud), detectAgent(cloud)]).toEqual([
      'github_actions',
      'github-copilot-cloud',
    ]);
    // A CI job with no harness.
    const job = { GITHUB_ACTIONS: 'true' };
    expect([detectCi(job), detectAgent(job)]).toEqual(['github_actions', undefined]);
  });

  it('names a run by each entry of the constant, every name in it set, as that entry', () => {
    for (const [service, names] of Object.entries(CI_VARIABLES)) {
      const env = Object.fromEntries(names.map((name) => [name, 'x']));
      expect(detectCi(env), names.join(' ')).toBe(service);
      expect(detectCi({ ...env, CI: '1' }), names.join(' ')).toBe(service);
      if (names.length > 1) {
        for (const name of names) expect(detectCi({ [name]: 'x' }), name).toBeUndefined();
      }
    }
    for (const name of GENERIC_CI_VARIABLES)
      expect(detectCi({ [name]: 'x' }), name).toBe('generic');
  });

  it('answers only a token of the fixed list: never a value the environment holds', () => {
    expect(CI_NAMES).toEqual([...Object.keys(CI_VARIABLES), GENERIC_CI]);
    expect(new Set(CI_NAMES).size).toBe(CI_NAMES.length);
    for (const name of CI_NAMES) expect(name).toMatch(/^[a-z][a-z0-9_]{0,31}$/);
    const values = ['github_actions', 'woodpecker', 'x'.repeat(500), '{"a":1}'];
    for (const value of values) {
      for (const env of [{ CI: value }, { GITHUB_ACTIONS: value }, { DRONE: value }]) {
        const answer = detectCi(env);
        expect(CI_NAMES).toContain(answer);
        if (value !== 'github_actions') expect(answer).not.toBe(value);
      }
    }
  });

  it('answers undefined for an environment that throws when read, and never throws', () => {
    const throwing = new Proxy({} as Record<string, string>, {
      get() {
        throw new Error('no environment');
      },
    });
    expect(detectCi(throwing)).toBeUndefined();
  });

  it('is the field the batch carries it in: an optional token of the list, each named with its variables', () => {
    const field = FIELDS.find((row) => row.where === 'envelope.runtime' && row.name === 'ci');
    expect(field).toMatchObject({ type: 'string', required: false, values: CI_NAMES });
    for (const [service, names] of Object.entries(CI_VARIABLES)) {
      expect(field?.says).toContain(
        `\`${service}\` when it sets ${names.map((n) => `\`${n}\``).join(' with ')}`,
      );
    }
    expect(field?.says).toContain('`jenkins` when it sets `JENKINS_URL` with `BUILD_ID`');
    expect(field?.says).toContain('`generic` when it sets `CI` or `CONTINUOUS_INTEGRATION`');
    expect(field?.says).toContain('no agent harness');
  });
});
