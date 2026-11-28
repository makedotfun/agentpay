/**
 * Which CI service, if any, this process is an automated run of (a CI job, a pipeline's test
 * step), from the variables CI services set on the jobs they run. A recorder reads it once, from
 * the environment it is given (the process's own), when it is made: one recorder a process, so one
 * answer a process, the same on every batch it sends. Never from a command's arguments, which an
 * agent writes. A variable counts when it is set to anything but empty, `0` or `false` (any case,
 * spaces around ignored); its value is never kept or sent: the answer is a token from the fixed
 * list `CI_NAMES`, which names the service whose own variable was set, never anything the
 * environment wrote.
 *
 * Why it is sent: an install id is one wallet home, and a CI job that makes a fresh home each run
 * would otherwise count as one more home each run. Which service named it is sent, and not only
 * that one did, because a bare `CI` is weak evidence: agent harnesses set it on the commands they
 * run to keep tools quiet (Cursor's agent sets `CI=1`), and cloud agents run inside CI services. So
 * the boards count a home apart as an automated run's only when every batch it sent named a CI and
 * no agent harness, and the split by service and harness can be read again from what was stored.
 */
import type { TelemetryEnv } from './switch.ts';

/**
 * The CI services named, each by its token and the variables that name it, in the order they are
 * tried: the first whose every variable is set is the answer. A service's own variable is taken,
 * not only the `CI` most services also set, because some set no `CI` at all, and because a job may
 * set `CI=false` to change a build tool's strictness while it is still an automated run (so
 * `CI=false` never unmarks a run a service's variable marks). Each is named for its service, so a
 * person's shell does not carry it by chance. Taken from the vendor list of `ci-info` (read
 * 2026-11-25), leaving out what a hosting platform also sets on the code it serves (Vercel,
 * Netlify, Render, Heroku), where agentpay may run for a person, and the bare `BUILD_ID`,
 * `BUILD_NUMBER` and `RUN_ID`, which other tools set too.
 */
export const CI_VARIABLES = {
  // GitHub Actions, and the Gitea and Forgejo runners that mirror its variables (so they are
  // named as it is).
  github_actions: ['GITHUB_ACTIONS'],
  gitlab_ci: ['GITLAB_CI'],
  circleci: ['CIRCLECI'],
  travis_ci: ['TRAVIS'],
  buildkite: ['BUILDKITE'],
  bitbucket_pipelines: ['BITBUCKET_BUILD_NUMBER'],
  appveyor: ['APPVEYOR'],
  drone: ['DRONE'],
  semaphore: ['SEMAPHORE'],
  cirrus_ci: ['CIRRUS_CI'],
  bitrise: ['BITRISE_IO'],
  codemagic: ['CM_BUILD_ID'],
  // Azure Pipelines, which sets no `CI`.
  azure_pipelines: ['TF_BUILD'],
  // Jenkins, which sets no `CI`. `JENKINS_URL` alone is also the Jenkins command-line client's
  // setting in a person's shell, so it counts only beside the build's own id.
  jenkins: ['JENKINS_URL', 'BUILD_ID'],
  // TeamCity, which sets no `CI`.
  teamcity: ['TEAMCITY_VERSION'],
  // Bamboo, which sets no `CI` (its variables are all `bamboo_`).
  bamboo: ['bamboo_planKey'],
  // AWS CodeBuild, Google Cloud Build, Harness CI, Codefresh, GoCD and Prow: each one's own.
  aws_codebuild: ['CODEBUILD_BUILD_ARN'],
  google_cloud_build: ['BUILDER_OUTPUT'],
  harness_ci: ['HARNESS_BUILD_ID'],
  codefresh: ['CF_BUILD_ID'],
  gocd: ['GO_PIPELINE_LABEL'],
  prow: ['PROW_JOB_ID'],
} as const;

/** A CI service `CI_VARIABLES` names. */
export type CiService = keyof typeof CI_VARIABLES;

/** The token for a run no listed service named, under a bare convention variable. */
export const GENERIC_CI = 'generic' as const;

/**
 * The convention most services follow (GitHub Actions, GitLab CI/CD, CircleCI, Travis CI,
 * Buildkite, Bitbucket Pipelines, AppVeyor, Drone, Woodpecker, Semaphore, Cirrus CI, Bitrise,
 * Codemagic and more), and Travis CI's and Cirrus CI's second name for it: set with no service's
 * own variable, the run is `generic`. This is also what an agent harness sets to keep tools quiet.
 */
export const GENERIC_CI_VARIABLES: readonly string[] = ['CI', 'CONTINUOUS_INTEGRATION'];

/** Every token a run can be named by: one per service, in `CI_VARIABLES`' order, then `generic`. */
export const CI_NAMES: readonly CiName[] = Object.freeze([
  ...(Object.keys(CI_VARIABLES) as CiService[]),
  GENERIC_CI,
]);
export type CiName = CiService | typeof GENERIC_CI;

/** Empty, `0` or `false`: a variable set so is not set. */
const UNSET = /^\s*(?:0|false)?\s*$/i;

/** Whether `name` is set to anything but empty, `0` or `false`. */
function isSet(env: TelemetryEnv, name: string): boolean {
  const value = env[name];
  return typeof value === 'string' && !UNSET.test(value);
}

/**
 * The CI service these variables say the run is an automated run of: the first entry of
 * `CI_VARIABLES` whose every name is set, else `generic` when one of `GENERIC_CI_VARIABLES` is
 * set, else undefined. Undefined for an environment that cannot be read.
 */
export function detectCi(env: TelemetryEnv): CiName | undefined {
  try {
    for (const [service, names] of Object.entries(CI_VARIABLES)) {
      if (names.every((name) => isSet(env, name))) return service as CiService;
    }
    return GENERIC_CI_VARIABLES.some((name) => isSet(env, name)) ? GENERIC_CI : undefined;
  } catch {
    return undefined;
  }
}
