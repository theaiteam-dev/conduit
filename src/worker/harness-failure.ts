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
 * The code of a call that ended with a nonzero exit and gave no result. Two
 * things say the CLI never ran. The programs the engine puts before it (the
 * cgroup join, setpriv, llexec) start a line with their name when they fail,
 * which can follow the shell's own error. And 126
 * and 127 are what a shell and `env` exit with when they cannot execute or find
 * a program, such as the interpreter a CLI script names. A CLI that does either
 * itself only loses its fallback.
 */
export function exitFailureCode(stderr: string, exitCode: number | undefined): 'harness-launch-failed' | 'harness-nonzero-exit' {
  return exitCode === 126 || exitCode === 127 || /^\s*(?:conduit: could not join containment cgroup|setpriv: |llexec: )/m.test(stderr)
    ? HARNESS_LAUNCH_FAILED_CODE
    : 'harness-nonzero-exit';
}
