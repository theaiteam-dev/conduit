/**
 * Writes to stdout that a caller can wait for (issue #216).
 *
 * `process.exit()` drops what a pipe has not taken yet, so anything longer than the pipe's buffer
 * (64 KiB on Linux) arrives cut short when the reader is slower than the process. Bun runs a
 * write's own callback once the pipe has the bytes. An empty write's callback, and on Bun 1.3.11
 * `end()`'s too, runs before that, so each write has to be waited for by itself.
 */

const pending = new Set<Promise<void>>();
let failure: Error | undefined;

export function writeStdout(text: string): void {
  const write = new Promise<void>((resolve) => {
    process.stdout.write(text, (err) => {
      // EPIPE: the reader has gone (`| head`), and there is nobody left to tell.
      if (err != null && (err as NodeJS.ErrnoException).code !== 'EPIPE') failure ??= err;
      resolve();
    });
  });
  pending.add(write);
  void write.then(() => pending.delete(write));
}

/**
 * Resolves once stdout has taken everything {@link writeStdout} was given, with the error of a
 * write that failed, such as a full disk behind a redirect.
 */
export async function flushStdout(): Promise<Error | undefined> {
  while (pending.size > 0) await Promise.all(pending);
  return failure;
}
