import type { BashWord } from './bash-lexer';

// Only the SDK's literal prefix rule. No wildcards in the verb, options,
// aliases for the executable, or additional argument patterns.
const GIT_RULE = /^Bash\(git ([a-z][a-z0-9-]*):\*\)$/;

/**
 * undefined preserves the executable-only policy. A Git argument rule opts
 * into scoped mode even when malformed, so a broad grant cannot mask a typo.
 */
export function gitSubcommandPolicy(tools: readonly string[]): ReadonlySet<string> | undefined {
  let allowed: Set<string> | undefined;
  for (const entry of tools) {
    if (typeof entry !== 'string' || !/^Bash\(git\s/.test(entry)) continue;
    allowed ??= new Set();
    const match = GIT_RULE.exec(entry);
    if (match) allowed.add(match[1]);
  }
  return allowed;
}

/**
 * Read argv after shell quote removal. Consume only global options with
 * known arity. In particular never skip arbitrary flags or config overrides
 * (-c, --config-env), which can change what Git runs.
 */
export function gitSubcommandAllowed(segment: readonly BashWord[], allowed: ReadonlySet<string>): boolean {
  for (let i = 1; i < segment.length; i++) {
    const word = segment[i].text;
    if (word === '--no-pager' || word === '-P') continue;
    // Scoped calls operate in the supplied working directory. Do not
    // accept -C, even for a relative path through a symlink.
    if (!allowed.has(word)) return false;
    if (word === 'diff' || word === 'log' || word === 'show') {
      for (const arg of segment.slice(i + 1)) {
        if (arg.text === '--') break;
        // Git also accepts unambiguous long-option abbreviations.
        const option = arg.text.split('=', 1)[0]!;
        if (option.startsWith('--o') && '--output'.startsWith(option)) return false;
      }
    }
    return true;
  }
  return false;
}
