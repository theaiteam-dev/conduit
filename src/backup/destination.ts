/**
 * Where a backup is written, and how it replaces the one before it (issue #232).
 *
 * The new backup is built in a hidden folder beside the destination and renamed
 * into place when it is finished. The previous backup is renamed aside just
 * before that and removed after it, so at every moment one whole backup
 * exists:
 *
 *   <name>                      the backup
 *   .<name>.partial-<random>    one being written, or left by a process that was killed
 *   .<name>.previous            the one before, for the moment between the two renames
 *
 * A process killed in that moment leaves no `<name>`. The next backup puts the
 * previous one back before it does anything else.
 */
import { randomBytes } from 'node:crypto';
import { closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { HARNESS_SESSIONS_DIRNAME } from '../worker/harness-session-store';
import { flock, FLOCK_HELD } from '../worker/host-lock';
import { JOURNAL_FILE, MANIFEST_FILE, STATE_FILE } from './manifest';

/** What a backup has at its top level. A folder with anything else in it is not replaced. */
const BACKUP_ENTRIES: ReadonlySet<string> = new Set([MANIFEST_FILE, STATE_FILE, JOURNAL_FILE, HARNESS_SESSIONS_DIRNAME]);

export function previousFolder(destination: string): string {
  return join(dirname(destination), `.${basename(destination)}.previous`);
}

export interface Destination {
  path: string;
  /** The empty folder to build the backup in. */
  staging: string;
  /** Put the finished backup in place. Throws with the previous one back in its place. */
  commit(): void;
  /** Remove what is left of a failed backup, and unlock. Safe after `commit`. */
  close(): void;
}

/**
 * Lock the destination and make the folder to build the backup in. `live` are
 * the live databases and the session store, which a backup must not replace.
 */
export function openDestination(folder: string, live: readonly string[], rename: typeof renameSync = renameSync): Destination {
  const given = resolve(folder);
  const givenParent = dirname(given);
  if (given === givenParent) throw new Error(`'${given}' cannot be a backup: name a folder inside it`);
  if (statSync(givenParent, { throwIfNoEntry: false })?.isDirectory() !== true) {
    throw new Error(`the folder '${givenParent}' does not exist, so nothing was created in it; make it, or mount it, first`);
  }
  // From here on through real paths, so that the comparisons with the live files hold.
  const parent = realpathSync(givenParent);
  const path = join(parent, basename(given));
  const previous = previousFolder(path);
  const partialPrefix = `.${basename(path)}.partial-`;

  const lock = openSync(parent, constants.O_RDONLY | constants.O_DIRECTORY);
  let staging: string | undefined;
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    try {
      if (staging !== undefined) rmSync(staging, { recursive: true, force: true });
    } catch {
      /* it has no finished name, and the next backup removes it */
    }
    staging = undefined;
    closeSync(lock);
  };
  try {
    const errno = flock(lock);
    if (errno === FLOCK_HELD) throw new Error(`another backup is being written in '${parent}'`);

    assertNotLive(path, live);
    if (lstatSync(path, { throwIfNoEntry: false }) === undefined && existsSync(join(previous, MANIFEST_FILE))) rename(previous, path);
    assertReplaceable(path, parent);
    // With the lock, whoever made these is gone. Some network filesystems have no lock: then they stay.
    if (errno === 0) {
      for (const name of readdirSync(parent)) {
        if (name.startsWith(partialPrefix)) rmSync(join(parent, name), { recursive: true, force: true });
      }
    }
    const made = join(parent, `${partialPrefix}${randomBytes(6).toString('hex')}`);
    mkdirSync(made, { mode: 0o700 });
    staging = made;
  } catch (err) {
    close();
    throw err;
  }

  return {
    path,
    staging,
    close,
    commit() {
      if (staging === undefined) throw new Error('this backup was already finished or abandoned');
      const hadPrevious = lstatSync(path, { throwIfNoEntry: false }) !== undefined;
      if (hadPrevious) {
        // Left by a commit that could not remove it. The backup at `path` is newer.
        rmSync(previous, { recursive: true, force: true });
        rename(path, previous);
      }
      try {
        rename(staging, path);
        fsyncSync(lock);
      } catch (err) {
        // After a failed sync the new backup is in place already, and may not survive a power cut.
        if (!existsSync(staging)) renameSync(path, staging);
        if (hadPrevious) rename(previous, path);
        throw err;
      }
      staging = undefined;
      if (hadPrevious) {
        try {
          rmSync(previous, { recursive: true, force: true });
        } catch {
          /* the new backup is in place; the next commit removes this one */
        }
      }
    },
  };
}

function assertNotLive(path: string, live: readonly string[]): void {
  const inside = (child: string, folder: string): boolean => child === folder || child.startsWith(folder + sep);
  for (const file of live) {
    // The session store may not exist yet. Its folder does.
    const real = existsSync(file) ? realpathSync(file) : join(realpathSync(dirname(file)), basename(file));
    if (inside(real, path) || inside(path, real)) throw new Error(`'${path}' cannot be a backup: the live file '${real}' is there`);
  }
}

/** Only an earlier backup or an empty folder is replaced, so a mistyped path deletes nothing. */
function assertReplaceable(path: string, parent: string): void {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st === undefined) return;
  if (!st.isDirectory()) throw new Error(`'${path}' exists and is not a folder`);
  if (isMountPoint(path, st.dev !== statSync(parent).dev)) {
    throw new Error(`'${path}' is a mount point, which cannot be replaced; name a folder inside it, such as '${join(path, 'conduit')}'`);
  }
  const names = readdirSync(path);
  const foreign = names.find((name) => !BACKUP_ENTRIES.has(name));
  if (names.length > 0 && (foreign !== undefined || !names.includes(MANIFEST_FILE))) {
    throw new Error(
      `'${path}' exists and is not a Conduit backup (${foreign !== undefined ? `it has '${foreign}'` : `it has no ${MANIFEST_FILE}`}); nothing was changed`,
    );
  }
}

/** A bind mount can have the device number of its parent, so on Linux the mount table decides. */
function isMountPoint(path: string, otherDevice: boolean): boolean {
  let table: string;
  try {
    table = readFileSync('/proc/self/mountinfo', 'utf8');
  } catch {
    return otherDevice;
  }
  // The fifth field is the mount point, with a space written as \040.
  return table.split('\n').some((line) =>
    line.split(' ')[4]?.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8))) === path);
}
