/**
 * Failure codes of a harness call that decide whether a station's fallback may
 * be used (issue #234, controller/harness-fallback.ts). An adapter puts one on
 * the error it throws, beside the older 'harness-timeout',
 * 'harness-idle-timeout', 'harness-nonzero-exit' and 'harness-rate-limited'.
 */

/** The CLI ended without a usable result: none, one that says it failed, or one with no usage. */
export const HARNESS_BAD_RESULT_CODE = 'harness-bad-result';

/** The agent's StructuredOutput result was missing or broke the declared fields. */
export const HARNESS_INVALID_STRUCTURED_OUTPUT_CODE = 'harness-invalid-structured-output';

/** The agent CLI could not be started: the host or the station's setup is wrong, not the agent. */
export const HARNESS_LAUNCH_FAILED_CODE = 'harness-launch-failed';

/**
 * The code of a call that ended with a nonzero exit, from what it printed on
 * stderr. The programs the engine puts before the CLI (the cgroup join,
 * setpriv, llexec) print their name first when they fail, and then the CLI
 * never ran. A CLI that prints such a line itself only loses its fallback.
 */
export function exitFailureCode(stderr: string): 'harness-launch-failed' | 'harness-nonzero-exit' {
  return /^\s*(?:conduit: could not join containment cgroup|setpriv: |llexec: )/.test(stderr)
    ? HARNESS_LAUNCH_FAILED_CODE
    : 'harness-nonzero-exit';
}
