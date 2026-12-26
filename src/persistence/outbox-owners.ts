/**
 * The v21 migration (issue #9): which run an old outbox row belongs to.
 *
 * Before v21 a station's outbox row was stored under the default run whatever
 * run had acted, so two runs with the same card, station and attempt shared one
 * row. A row gets a run id only when exactly one run in the database can have
 * written it. Any other row is set aside under NO_RUN, which no run can be
 * named, and each unfinished card that may still act on it is noted in
 * `outbox_unresolved`. `reconcileOnResume` holds such a card and sends nothing.
 */
import type { Database } from 'bun:sqlite';
import { DEFAULT_RUN_ID } from './db';

/** The run id of a row whose run is not known. Not a valid run id. */
const NO_RUN = '';

/** A run registered this long after a row was written did not write it. */
const START_TOLERANCE_SECONDS = 300;

export const OUTBOX_UNRESOLVED_DDL = `
  CREATE TABLE IF NOT EXISTS outbox_unresolved (
    run_id TEXT NOT NULL, idempotency_key TEXT NOT NULL,
    PRIMARY KEY (run_id, idempotency_key)
  )
`;

interface Row { id: number; idempotency_key: string; payload_json: string; created_at: number }
interface Candidate { run_id: string; id: string; lane: string; status: string; attempt: number; started_at: number | null }
interface Action { flow: string; card: string; station: string; attempt: number }

function readAction(payloadJson: string): Action | null {
  try {
    const { flow, card, station, attempt } = JSON.parse(payloadJson) as Record<string, unknown>;
    return typeof card === 'string' && typeof station === 'string' && Number.isInteger(attempt)
      ? { flow: String(flow), card, station, attempt: attempt as number }
      : null;
  } catch {
    return null;
  }
}

/** The action a station's key names, for a row whose payload cannot be read. */
function actionFromKey(key: string): Action | null {
  const parts = /^([^:]+):(.+):([^:]+):(\d+)$/.exec(key);
  return parts && { flow: parts[1]!, card: parts[2]!, station: parts[3]!, attempt: Number(parts[4]) };
}

/**
 * What a card's place says about a row of its station and attempt. A card is at
 * a station once per attempt: `next` has no cycles, and a rework raises the
 * attempt.
 *
 *   past      it has left the station for good
 *   acting    a crash interrupted it while it worked there
 *   unclear   it may have acted, and it may still act
 *   not_there it has not started there, or it will not come back at this attempt
 */
function placeOf(card: Candidate, action: Action): 'past' | 'acting' | 'unclear' | 'not_there' {
  if (card.attempt > action.attempt || card.status === 'complete' || card.status === 'scrapped') return 'past';
  if (card.lane === 'hold') return 'unclear';
  if (card.lane !== action.station || card.status === 'waiting') return 'not_there';
  if (card.status === 'awaiting_children') return 'past';
  return ['working', 'interrupted', 'done_pending_ack'].includes(card.status) ? 'acting' : 'unclear';
}

/** Give every old outbox row its run, or set it aside. The caller holds the transaction. */
export function assignOutboxOwners(db: Database): void {
  const cards = new Map<string, Candidate[]>();
  for (const card of db.query(`
    SELECT c.run_id, c.id, c.lane, c.status, c.attempt, r.created_at AS started_at
    FROM cards c LEFT JOIN runs r ON r.run_id = c.run_id
  `).all() as Candidate[]) {
    const sameId = cards.get(card.id);
    if (sameId) sameId.push(card);
    else cards.set(card.id, [card]);
  }
  const move = db.query('UPDATE OR IGNORE outbox SET run_id = ? WHERE id = ?');
  const note = db.query('INSERT OR IGNORE INTO outbox_unresolved (run_id, idempotency_key) VALUES (?, ?)');

  const rows = db.query('SELECT id, idempotency_key, payload_json, created_at FROM outbox WHERE run_id = ?')
    .all(DEFAULT_RUN_ID) as Row[];
  for (const row of rows) {
    const key = row.idempotency_key;
    const payload = readAction(row.payload_json);
    let owner = NO_RUN;
    if (payload?.flow === 'egress') {
      // A file upload has always named its run.
      if (payload.station === 'slack_file') continue;
      // A question names its run only as hitl::<run>::<card>::<station>::<attempt>.
      // The engine never asks for the older, shorter keys again.
      const [kind, run, card, ...rest] = key.split('::');
      if (kind === 'hitl' && rest.length === 2 && cards.get(card!)?.some((c) => c.run_id === run)) owner = run!;
    } else {
      const action = payload ?? actionFromKey(key);
      const candidates = action === null ? [] : (cards.get(action.card) ?? []).filter((card) =>
        card.attempt >= action.attempt
        && (card.started_at === null || card.started_at <= row.created_at + START_TOLERANCE_SECONDS));
      const certain = payload !== null && candidates.length === 1;
      for (const card of candidates) {
        const place = placeOf(card, action!);
        if (certain && (place === 'past' || place === 'acting')) owner = card.run_id;
        else if (place === 'acting' || place === 'unclear') note.run(card.run_id, key);
      }
    }
    if (owner === DEFAULT_RUN_ID) continue;
    // A run that already has its own row with this key keeps that one.
    if (move.run(owner, row.id).changes === 0) move.run(NO_RUN, row.id);
  }
}
