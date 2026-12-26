/**
 * The question a rank station asks a person, and the answer to it (issue #261).
 *
 * A question is named by run, card, station and attempt. An answer counts only
 * for the question whose id it carries: the station and attempt of its journal
 * row say where the card was when it arrived, which a late answer gets wrong.
 */
import type { ConduitDB } from '../persistence/db';
import { parseStopCause, type CardStopCause } from '../run/stop-cause';

export interface AskedCard {
  runId: string;
  cardId: string;
  station: string;
  attempt: number;
}

/** The id the engine gives the question the card asks where it is now. */
export function questionId({ runId, cardId, station, attempt }: AskedCard): string {
  return `hitl::${runId}::${cardId}::${station}::${attempt}`;
}

/** Whether `id` names the card's current question. Older engines left the run out of the id. */
function namesCurrentQuestion(card: AskedCard, id: unknown): boolean {
  return id === questionId(card) || id === `hitl::${card.cardId}::${card.station}::${card.attempt}`;
}

/** The last answer to the card's current question, or null. Every decision about an answer uses this. */
export function currentAnswer(db: ConduitDB, card: AskedCard): { selection: string; correlationId: string } | null {
  const answer = db.getJournalSpansForRun(card.runId, card.cardId).findLast((span) =>
    span.name === 'hitl.selection' && typeof span.attributes.selection === 'string' &&
    namesCurrentQuestion(card, span.attributes.correlation_id));
  if (!answer) return null;
  return { selection: answer.attributes.selection as string, correlationId: answer.attributes.correlation_id as string };
}

/**
 * The id of the question a held card waits on, or null when it is held for any
 * other reason. An engine before schema 15 stored no cause, so a card without
 * one is read from the card log, whose last row must name the question.
 */
export function openQuestion(db: ConduitDB, card: AskedCard, stopCauseJson: string | null): string | null {
  let id: string;
  if (stopCauseJson !== null) {
    const cause = parseStopCause<CardStopCause>(stopCauseJson);
    if (cause?.code !== 'awaiting_human') return null;
    id = cause.detail.correlation_id;
  } else {
    const last = db.getCardLogForRun(card.runId, card.cardId).at(-1);
    if (last?.kind !== 'terminal') return null;
    id = last.reason;
  }
  return namesCurrentQuestion(card, id) ? id : null;
}
