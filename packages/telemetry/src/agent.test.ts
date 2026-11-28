import { describe, expect, it } from 'vitest';
import { detectAgent } from './agent.ts';
import { AGENTS, type Agent } from './schema.ts';

describe('detectAgent', () => {
  const table: readonly (readonly [Record<string, string>, Agent | undefined])[] = [
    [{}, undefined],
    [{ PATH: '/usr/bin', HOME: '/home/a', TERM_PROGRAM: 'vscode' }, undefined],
    [{ CLAUDECODE: '1' }, 'claude-code'],
    [{ CLAUDE_CODE: '1' }, 'claude-code'],
    [{ CLAUDE_CODE_ENTRYPOINT: 'cli' }, 'claude-code'],
    [{ CLAUDECODE: '1', CLAUDE_CODE_IS_COWORK: '1' }, 'claude-cowork'],
    [{ CLAUDE_CODE_ENTRYPOINT: 'sdk-ts', CLAUDE_CODE_IS_COWORK: 'yes' }, 'claude-cowork'],
    [{ CODEX_SANDBOX: 'seatbelt' }, 'codex'],
    [{ CODEX_CI: '1' }, 'codex'],
    [{ CODEX_THREAD_ID: 'x' }, 'codex'],
    [{ CODEX_SANDBOX_NETWORK_DISABLED: '1' }, 'codex'],
    [{ CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'Codex Desktop' }, 'codex'],
    [{ CURSOR_TRACE_ID: 'x' }, 'cursor'],
    [{ CURSOR_AGENT: '1' }, 'cursor-cli'],
    [{ GEMINI_CLI: '1' }, 'gemini-cli'],
    [{ COPILOT_MODEL: 'x' }, 'github-copilot'],
    [{ COPILOT_ALLOW_ALL: 'true' }, 'github-copilot'],
    [{ COPILOT_GITHUB_TOKEN: 'x' }, 'github-copilot'],
    // GitHub's Copilot cloud agent, by the variables GitHub documents in its sandbox. It runs
    // inside GitHub Actions, whose own variables name the CI, never the harness.
    [{ GITHUB_COPILOT_GIT_TOKEN: 'x' }, 'github-copilot-cloud'],
    [{ COPILOT_AGENT_PROMPT: 'fix the failing test' }, 'github-copilot-cloud'],
    [{ GITHUB_ACTIONS: 'true', CI: 'true', COPILOT_AGENT_PROMPT: 'x' }, 'github-copilot-cloud'],
    [{ COPILOT_AGENT_PROMPT: 'x', COPILOT_MODEL: 'y' }, 'github-copilot-cloud'],
    [{ GITHUB_COPILOT_API_TOKEN: 'x' }, undefined],
    [{ GITHUB_ACTIONS: 'true', CI: 'true' }, undefined],
    // A harness that runs as a third-party agent in the same cloud is named as itself.
    [{ COPILOT_AGENT_PROMPT: 'x', CLAUDECODE: '1' }, 'claude-code'],
    [{ ANTIGRAVITY_AGENT: '1' }, 'antigravity'],
    [{ ANTIGRAVITY_CLI_ALIAS: 'agy' }, 'antigravity'],
    [{ ANTIGRAVITY_PROJECT_ID: 'p' }, 'antigravity'],
    [{ AUGMENT_AGENT: '1' }, 'augment-cli'],
    [{ OPENCODE: '1' }, 'opencode'],
    [{ OPENCODE_CLIENT: 'tui' }, 'opencode'],
    [{ OPENCODE_SERVER: 'x' }, 'opencode'],
    [{ KIRO_SESSION_ID: 'x' }, 'kiro'],
    [{ REPL_ID: 'x' }, 'replit'],
    [{ CLINE_ACTIVE: 'true' }, 'other'],
    [{ GROK_SESSION_ID: 'x' }, 'other'],
    [{ AMP_CURRENT_THREAD_ID: 'x' }, 'other'],
    [{ AI_AGENT: 'goose' }, 'other'],
    [{ AGENT: 'amp' }, 'other'],
    // An agent run inside an editor's terminal is the agent's.
    [{ CURSOR_TRACE_ID: 'x', CLAUDECODE: '1' }, 'claude-code'],
    [{ REPL_ID: 'x', CODEX_THREAD_ID: 'y' }, 'codex'],
    [{ CURSOR_TRACE_ID: 'x', CURSOR_AGENT: '1' }, 'cursor-cli'],
    // A specific variable beats a self-naming one.
    [{ AI_AGENT: 'claude-code_2-1-227_agent', GEMINI_CLI: '1' }, 'gemini-cli'],
  ];

  for (const [env, agent] of table) {
    it(`${JSON.stringify(env)} -> ${agent}`, () => {
      expect(detectAgent(env)).toBe(agent);
    });
  }

  it('answers from presence only: a value never names the agent', () => {
    // AI_AGENT spelling a listed harness is still only "some harness".
    expect(detectAgent({ AI_AGENT: 'claude-code' })).toBe('other');
    expect(detectAgent({ AI_AGENT: 'cursor' })).toBe('other');
    // Values other tools test (TERM_PROGRAM=kiro, CURSOR_EXTENSION_HOST_ROLE=agent-exec) name none.
    expect(detectAgent({ TERM_PROGRAM: 'kiro' })).toBeUndefined();
    expect(detectAgent({ CURSOR_EXTENSION_HOST_ROLE: 'agent-exec' })).toBeUndefined();
    // Any non-blank value is the same answer.
    for (const value of ['1', '0', 'false', 'no', 'x'.repeat(5000)]) {
      expect(detectAgent({ CLAUDECODE: value })).toBe('claude-code');
    }
  });

  it('reads a blank or unset variable as absent', () => {
    expect(detectAgent({ CLAUDECODE: '' })).toBeUndefined();
    expect(detectAgent({ CLAUDECODE: '   ' })).toBeUndefined();
    expect(detectAgent({ CLAUDECODE: undefined })).toBeUndefined();
    expect(detectAgent({ CLAUDECODE: '1', CLAUDE_CODE_IS_COWORK: '' })).toBe('claude-code');
  });

  it('answers only names in AGENTS, and never devin', () => {
    const answers = new Set(table.map(([env]) => detectAgent(env)));
    for (const answer of answers) {
      if (answer !== undefined) expect(AGENTS).toContain(answer);
    }
    expect(answers.has('devin')).toBe(false);
  });

  it('names no harness when the environment throws when read', () => {
    const env = new Proxy(
      {},
      {
        get() {
          throw new Error('unreadable');
        },
      },
    );
    expect(detectAgent(env)).toBeUndefined();
  });
});
