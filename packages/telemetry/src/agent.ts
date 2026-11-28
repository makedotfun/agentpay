/**
 * The harness that spawned this process, from the PRESENCE of the variables harnesses set on the
 * commands they run: a variable counts when it is set to anything but blank, and its value is
 * never read beyond that, never compared and never kept.
 *
 * Each name was read on 2026-11-24 in the current source of the three detectors the research
 * package cites:
 * - `@vercel/detect-agent` (`vercel/vercel` `packages/detect-agent/src/index.ts`), which `AGENTS`
 *   was taken from;
 * - the Stripe CLI (`stripe/stripe-cli` `pkg/useragent/useragent.go`, `DetectAIAgent`);
 * - Wrangler (`cloudflare/workers-sdk` `packages/wrangler/src/utils/detect-agent.ts`), which calls
 *   `am-i-vibing` (`ascorbic/am-i-vibing` `packages/am-i-vibing/src/providers.ts`).
 * GitHub's Copilot cloud agent is named from GitHub's own documentation, which none of them reads.
 * A rule those tools write over a variable's VALUE is left out (`OPENCODE=1` as such,
 * `CURSOR_EXTENSION_HOST_ROLE=agent-exec`, `TERM_PROGRAM=kiro`, `TERM_PROGRAM=vscode` with
 * `GIT_PAGER=cat`), as is a file or process-tree check (Devin's `/opt/.devin`): `devin` is never
 * answered here, only by a caller that knows it.
 */
import type { Agent } from './schema.ts';
import type { TelemetryEnv } from './switch.ts';

/** One harness and the variables whose presence names it. */
interface AgentRule {
  readonly agent: Agent;
  readonly names: readonly string[];
}

/** Claude Code's variables (detect-agent; the Stripe CLI; am-i-vibing). */
const CLAUDE = ['CLAUDECODE', 'CLAUDE_CODE'] as const;
/** Set beside Claude Code's when the session is Cowork's (detect-agent). */
const CLAUDE_COWORK = 'CLAUDE_CODE_IS_COWORK';

/**
 * In order, first match wins. The variables an agent sets on the commands it runs come first;
 * after them the host names the Stripe CLI falls back to; then the variables an editor sets on
 * every terminal it opens, a human's as well as its agent's (`CURSOR_TRACE_ID`, `REPL_ID`), so an
 * agent run inside one is named as the agent; last the self-naming `AI_AGENT` and `AGENT`.
 */
const RULES: readonly AgentRule[] = [
  // detect-agent; am-i-vibing (`ANTIGRAVITY_PROJECT_ID`); the Stripe CLI (`ANTIGRAVITY_CLI_ALIAS`).
  {
    agent: 'antigravity',
    names: ['ANTIGRAVITY_AGENT', 'ANTIGRAVITY_PROJECT_ID', 'ANTIGRAVITY_CLI_ALIAS'],
  },
  { agent: 'claude-code', names: CLAUDE },
  // detect-agent; the Stripe CLI (`CODEX_SANDBOX_NETWORK_DISABLED`); am-i-vibing.
  {
    agent: 'codex',
    names: ['CODEX_SANDBOX', 'CODEX_CI', 'CODEX_THREAD_ID', 'CODEX_SANDBOX_NETWORK_DISABLED'],
  },
  // detect-agent (the Stripe CLI reads the same variable as Cursor's).
  { agent: 'cursor-cli', names: ['CURSOR_AGENT'] },
  // detect-agent; the Stripe CLI; am-i-vibing.
  { agent: 'gemini-cli', names: ['GEMINI_CLI'] },
  // detect-agent; am-i-vibing.
  { agent: 'augment-cli', names: ['AUGMENT_AGENT'] },
  // detect-agent (`OPENCODE`, `OPENCODE_CLIENT`); the Stripe CLI; am-i-vibing (the other four).
  {
    agent: 'opencode',
    names: [
      'OPENCODE',
      'OPENCODE_CLIENT',
      'OPENCODE_BIN_PATH',
      'OPENCODE_SERVER',
      'OPENCODE_APP_INFO',
      'OPENCODE_MODES',
    ],
  },
  // The Stripe CLI (its `TERM_PROGRAM=kiro` rule reads a value and a terminal: left out).
  { agent: 'kiro', names: ['KIRO_SESSION_ID'] },
  // GitHub's Copilot cloud agent (its coding agent): GitHub's hooks reference, "Cloud agent
  // execution environment", read 2026-11-25, says `GITHUB_COPILOT_GIT_TOKEN` is set in its sandbox
  // and `COPILOT_AGENT_PROMPT` holds the prompt the job was invoked with. Its
  // `GITHUB_COPILOT_API_TOKEN` is left out: other tools ask a person to set that name in their
  // shell. Before the Copilot CLI's rule, so a cloud session is named as the cloud agent; after the
  // agents above, which may also run there as a third-party agent.
  { agent: 'github-copilot-cloud', names: ['GITHUB_COPILOT_GIT_TOKEN', 'COPILOT_AGENT_PROMPT'] },
  // detect-agent.
  {
    agent: 'github-copilot',
    names: ['COPILOT_MODEL', 'COPILOT_ALLOW_ALL', 'COPILOT_GITHUB_TOKEN'],
  },
  // Harnesses `AGENTS` does not list, by their own variables: Cline, Hermes, Grok Build and
  // OpenClaw (the Stripe CLI); Amp, Qwen Code, Crush, Warp's agent and Pi (am-i-vibing).
  {
    agent: 'other',
    names: [
      'CLINE_ACTIVE',
      'HERMES_AGENT',
      'GROK_AGENT',
      'GROK_SESSION_ID',
      'OPENCLAW_SHELL',
      'AMP_CURRENT_THREAD_ID',
      'QWEN_CODE',
      'CRUSH',
      'OZ_RUN_ID',
      'PI_CODING_AGENT',
    ],
  },
  // The Stripe CLI's host fallbacks: a surface of Claude Code or Codex names itself here when the
  // agent's own variables are not set.
  { agent: 'claude-code', names: ['CLAUDE_CODE_ENTRYPOINT'] },
  { agent: 'codex', names: ['CODEX_INTERNAL_ORIGINATOR_OVERRIDE'] },
  // detect-agent; am-i-vibing (each also a human's terminal in the editor).
  { agent: 'cursor', names: ['CURSOR_TRACE_ID'] },
  { agent: 'replit', names: ['REPL_ID'] },
  // A harness that names itself (detect-agent and the Stripe CLI read `AI_AGENT`; the Stripe CLI
  // reads `AGENT`, "the name Goose, Amp and Bun use"): only that one is there, never which.
  { agent: 'other', names: ['AI_AGENT', 'AGENT'] },
];

/** Whether `name` is set to anything but blank. */
function present(env: TelemetryEnv, name: string): boolean {
  const value = env[name];
  return typeof value === 'string' && value.trim() !== '';
}

/** The harness these variables name, or undefined when none is set (or `env` cannot be read). */
export function detectAgent(env: TelemetryEnv): Agent | undefined {
  try {
    for (const { agent, names } of RULES) {
      if (!names.some((name) => present(env, name))) continue;
      if (agent === 'claude-code' && present(env, CLAUDE_COWORK)) return 'claude-cowork';
      return agent;
    }
  } catch {
    // An environment that throws when read names no harness.
  }
  return undefined;
}
