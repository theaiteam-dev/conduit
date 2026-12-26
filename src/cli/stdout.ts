/**
 * Writes to stdout that a caller can wait for (issue #216).
 *
 * `process.exit()` drops what a pipe has not taken yet, so anything longer than the pipe's buffer
 * (64 KiB on Linux) arrives cut short when the reader is slower than the process. Bun runs a
 * write's own callback once the pipe has the bytes. An empty write's callback, and on Bun 1.3.11
 * `end()`'s too, runs before that, so each write has to be waited for by itself.
 */

const pending = new Set<Promise<void>>();

export function writeStdout(text: string): void {
  const write = new Promise<void>((resolve) => {
    // The callback also runs when the reader has gone (EPIPE), and there is nobody left to tell.
    process.stdout.write(text, () => resolve());
  });
  pending.add(write);
  void write.then(() => pending.delete(write));
}

/** Resolves once the reader's pipe has taken everything {@link writeStdout} was given. */
export async function flushStdout(): Promise<void> {
  while (pending.size > 0) await Promise.all(pending);
}
