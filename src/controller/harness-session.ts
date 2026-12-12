/**
 * The executor's side of a keyed harness session (issue #180).
 *
 * Before a keyed station invokes its adapter, `prepareHarnessSession`:
 *
 *   1. reads the key from the station's first declared input (resolved like
 *      every other input, card scope included) with the ingress `run_key`
 *      resolver, so a part is the first of its JSON path alternatives that
 *      is a non-empty scalar;
 *   2. names the key's directory (harness-session-store.ts) and creates it;
 *   3. takes the key's lease in the state DB, waiting while another live
 *      process holds it, up to the station's own timeout plus a margin;
 *   4. under run_as (issue #182), makes the login's own directory for the key
 *      (harness-session-store.ts `ensureRunAsSessionSlot`), as that login.
 *
 * Any step that fails returns a reason, and the executor holds the card: a
 * keyed station never runs without its session, and never guesses a key.
 *
 * `binding()` is called per invoke, so a retry within one dispatch resumes the
 * session the previous attempt stored. A rate-limit park releases the lease
 * and re-readies the card; its next dispatch takes the lease again and reads
 * the id the parked call stored, so it continues the same session.
 */

import { readFileSync } from 'node:fs';
import type { Database } from 'bun:sqlite';
import type { ConduitDB } from '../persistence/db';
import type { FlowConfig, StationConfig } from '../types/kernel';
import type { HarnessSessionBinding } from '../worker/harness-adapter';
import { resolveInputPath } from '../flow/resolve-input';
import { resolveRunKey } from '../ingress/run-key';
import {
  ensureHarnessSessionDir, ensureRunAsSessionSlot, harnessSessionDir, harnessSessionsRoot, recoverInterruptedSwap,
} from '../worker/harness-session-store';
import type { RunAsSpec } from '../worker/run-as';
import type { LeaseLiveness } from '../run/run-lock';
import {
  acquireHarnessSessionLease, harnessSessionKeyJson, readHarnessSession, recordHarnessSessionId,
  releaseHarnessSessionLease, type HarnessSessionRef,
} from '../run/harness-sessions';

/** How often a card waiting on a key held by another process checks again. */
export const SESSION_LEASE_POLL_MS = 2_000;
/** Added to the station's timeout to bound the wait: a holder that ran its full timeout has let go by then. */
const SESSION_LEASE_WAIT_MARGIN_MS = 60_000;

export interface PreparedHarnessSession {
  ref: HarnessSessionRef;
  storeDir: string;
  /** The binding for one invoke, with the id stored for the key at the time of the call. */
  binding(): HarnessSessionBinding;
  /** Release the key's lease. Safe to call more than once. */
  release(): void;
}

export type PrepareHarnessSessionResult = { ok: true; session: PreparedHarnessSession } | { ok: false; reason: string };

export interface PrepareHarnessSessionArgs {
  db: ConduitDB;
  stateDb: Database;
  flow: FlowConfig;
  stationId: string;
  stationConfig: StationConfig;
  projectRoot: string;
  ownedPaths: readonly string[] | undefined;
  /** The station's invocation timeout, which bounds the wait for a busy key. */
  timeoutMs: number;
  sleep: (ms: number) => Promise<void>;
  /** Wall clock for the lease and the recorded id, epoch ms. */
  nowMs?: () => number;
  pid?: number;
  liveness?: LeaseLiveness;
  /** The login the call's child runs as (issue #182). Absent: the kernel keeps the files itself, as before. */
  runAs?: RunAsSpec;
}

/** Read the key parts from the station's first declared input. */
function resolveSessionKey(args: PrepareHarnessSessionArgs): { ok: true; parts: string[] } | { ok: false; reason: string } {
  const { stationConfig, projectRoot, ownedPaths } = args;
  const inputName = stationConfig.inputs[0];
  if (inputName === undefined) return { ok: false, reason: 'the station declares no input to read its session key from' };
  let doc: unknown;
  try {
    const path = resolveInputPath(inputName, projectRoot, ownedPaths, stationConfig.input_scope?.owned_dir);
    // Synchronous on purpose: a station input is a small JSON document, and the key must be known before the
    // lease is asked for, with nothing else running in between.
    doc = JSON.parse(readFileSync(path, 'utf-8'));
  } catch (e) {
    return { ok: false, reason: `cannot read its session key from input '${inputName}': ${(e as Error).message}` };
  }
  const resolved = resolveRunKey(stationConfig.session!.key, { headers: {}, body: doc });
  if (!resolved.ok) return { ok: false, reason: `its session key did not resolve from input '${inputName}': ${resolved.reason}` };
  return { ok: true, parts: resolved.parts };
}

export async function prepareHarnessSession(args: PrepareHarnessSessionArgs): Promise<PrepareHarnessSessionResult> {
  const { db, stateDb, flow, stationId, timeoutMs, sleep } = args;
  const nowMs = args.nowMs ?? Date.now;
  const pid = args.pid ?? process.pid;
  if (flow.name === undefined) return { ok: false, reason: "the flow has no 'flow:' name to key its session by" };

  const key = resolveSessionKey(args);
  if (!key.ok) return key;
  const ref: HarnessSessionRef = { flow: flow.name, station: stationId, key: harnessSessionKeyJson(key.parts) };

  const root = harnessSessionsRoot(stateDb.filename);
  if (root === undefined) {
    return { ok: false, reason: 'the state DB is in memory, so there is no directory to keep session files next to it' };
  }
  const storeDir = harnessSessionDir(root, ref.flow, ref.station, ref.key);

  const polls = Math.ceil((timeoutMs + SESSION_LEASE_WAIT_MARGIN_MS) / SESSION_LEASE_POLL_MS);
  let lastHolder: number | undefined;
  for (let i = 0; ; i++) {
    const lease = acquireHarnessSessionLease(db, ref, pid, Math.floor(nowMs() / 1000), args.liveness);
    if (lease.acquired) break;
    lastHolder = lease.holderPid;
    if (i >= polls) {
      return {
        ok: false,
        reason: `its session key ${ref.key} is in use by ${lastHolder !== undefined ? `process ${lastHolder}` : 'another process'}, which still held it after ${
          Math.round((timeoutMs + SESSION_LEASE_WAIT_MARGIN_MS) / 1000)
        }s`,
      };
    }
    await sleep(SESSION_LEASE_POLL_MS);
  }

  // Holding the lease: the directory is made here, not before the wait, because a `session drop` that ran while
  // this call waited removed it. If it cannot be made the lease goes back, since no call will use it.
  try {
    ensureHarnessSessionDir(storeDir, ref);
  } catch (e) {
    releaseHarnessSessionLease(db, ref, pid);
    return { ok: false, reason: `cannot create its session directory '${storeDir}': ${(e as Error).message}` };
  }

  // Finish a swap an earlier process died in, before the session is read.
  try {
    recoverInterruptedSwap(storeDir);
  } catch {
    /* a session that cannot be recovered is started fresh and journaled as session-lost */
  }

  // Issue #182: under run_as the files live in a directory the login owns. One that cannot be made is a
  // deployment problem, like a store directory that cannot be made, so the card holds.
  if (args.runAs !== undefined) {
    try {
      ensureRunAsSessionSlot(storeDir, args.runAs);
    } catch (e) {
      releaseHarnessSessionLease(db, ref, pid);
      return {
        ok: false,
        reason: `cannot make its session directory for run_as user '${args.runAs.user.name}': ${(e as Error).message.replace(/^run_as: /, '')}`,
      };
    }
  }

  let released = false;
  return {
    ok: true,
    session: {
      ref,
      storeDir,
      binding(): HarnessSessionBinding {
        const resumeId = readHarnessSession(db, ref)?.sessionId ?? undefined;
        return {
          storeDir,
          ...(resumeId !== undefined ? { resumeId } : {}),
          onSessionId: (id) => recordHarnessSessionId(db, ref, id, Math.floor(nowMs() / 1000)),
        };
      },
      release(): void {
        if (released) return;
        released = true;
        releaseHarnessSessionLease(db, ref, pid);
      },
    },
  };
}
