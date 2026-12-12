/**
 * Harness event stream (issue #70).
 *
 * A Conduit-owned, harness-neutral vocabulary for what a `kind: harness`
 * invocation does while it runs. The first five kinds are a vendored subset of
 * the AI SDK's `UIMessageChunk` shapes (`text-delta`, `reasoning-delta`,
 * `tool-input-start`, `tool-input-available`, `tool-output-available`), so a
 * later encoder can hand them to `useChat` without translation. Conduit takes
 * the vocabulary, not the dependency: nothing here imports `ai` or `@ai-sdk/*`.
 * `usage`, `rate-limit` and `lifecycle` are Conduit's own.
 *
 * Numbering and stamping are split between two owners (the #70 decisions):
 *   - The ADAPTER numbers `seq` from 0 within one `invoke()` call and holds no
 *     state across calls (createHarnessEventEmitter).
 *   - The EXECUTOR stamps `attempt` and an `invocationId` minted per `invoke()`
 *     call (stampHarnessEvents). Two invocations can share an attempt (a
 *     rate-limit park re-invokes without consuming one; a gated station's
 *     critic runs under the maker's attempt), so the invocation, not the
 *     attempt, is the key. Order within a call is `seq`; across calls, time.
 */

import { randomUUID } from 'node:crypto';
import type { RateLimitWindow, UsageBreakdown } from './harness-adapter';

/** One event as a mapper or adapter produces it, before it is numbered. */
export type HarnessEventBody =
  /** One whole assistant text block (no partial messages, so one per block). */
  | { type: 'text-delta'; id: string; delta: string }
  /** One whole thinking block. The CLI may redact its text to ''. */
  | { type: 'reasoning-delta'; id: string; delta: string }
  | { type: 'tool-input-start'; toolCallId: string; toolName: string }
  | { type: 'tool-input-available'; toolCallId: string; toolName: string; input: unknown }
  | {
      type: 'tool-output-available';
      toolCallId: string;
      /** The tool_result content as the harness reported it (string or blocks). */
      output: unknown;
      /** Conduit extension: the harness flagged the result as an error. */
      isError: boolean;
      /**
       * Conduit extension: the harness's raw structured tool result, when it
       * sent one. Not parsed: a Bash result carries no clean exit code.
       */
      toolUseResult?: unknown;
    }
  /**
   * Cumulative usage for the invocation so far, not a delta since the last
   * `usage` event. One invocation can emit several (a Claude stream emits one
   * per `result`, issue #108), and each supersedes the one before: the latest
   * `seq` per `invocationId` is the invocation's figure. Never sum them.
   */
  | {
      type: 'usage';
      /**
       * Total across every class. The last event of an invocation carries the
       * same figure as KnownUsage.tokens.
       */
      tokens: number;
      breakdown: UsageBreakdown;
      costUsd?: number;
      /**
       * Issue #180: the context size of the invocation's last main-thread
       * request, in tokens (its uncached input plus cache reads plus cache
       * writes). It is what the next request would start from, so a flow can
       * end a session that has grown large. Absent when the adapter did not
       * see a main-thread request with usage.
       */
      contextTokens?: number;
    }
  /**
   * The per-call gate's answer for one tool call (issue #21). Emitted for every
   * call the gate sees, allowed or not, since the SDK reports a hook denial
   * nowhere else (`result.permission_denials` stays empty for it).
   * `agentId` is set when the call came from inside a subagent.
   */
  | {
      type: 'gate-decision';
      toolCallId?: string;
      toolName: string;
      decision: 'allow' | 'deny' | 'hold';
      code?: string;
      reason?: string;
      agentId?: string;
    }
  | { type: 'rate-limit'; status?: string; usingOverage?: boolean; windows: RateLimitWindow[] }
  | {
      type: 'lifecycle';
      /**
       * `start` precedes the spawn; exactly one of `end`, `timeout` and
       * `idle-timeout` closes the call. `end` covers every exit that was not a
       * timeout kill, including a nonzero exit and a runner that threw before
       * reporting one. `session-lost` (issue #180) says a keyed session could
       * not be resumed (its stored transcript was missing, or the CLI refused
       * the id) and the call went on in a fresh session. When the CLI refused
       * it, the refused process's `start` and `end` precede it and the fresh
       * session's `start` follows it, under the same invocation.
       * `session-not-kept` (issue #180) follows the closing phase when the
       * session the call ran in could not be stored for its key (the copy
       * failed, or no regular transcript was found for the id), so the key's
       * next call resumes the session stored before this one.
       * `session-baseline-missing` (issue #180) precedes `start` when a
       * resumed session has no readable billing baseline, so the call is
       * billed from its own requests rather than the CLI's session totals.
       * `session-totals-backwards` (issue #182) comes before the call's usage
       * when a resumed session's reported totals are below its billing
       * baseline (the transcript the CLI restores them from was rewritten),
       * so the call is billed from its own requests too.
       */
      phase:
        | 'start' | 'end' | 'timeout' | 'idle-timeout'
        | 'session-lost' | 'session-not-kept' | 'session-baseline-missing' | 'session-totals-backwards';
      /** On `end`, when the process reported one. */
      exitCode?: number;
    };

/** An event as an adapter delivers it: numbered within its `invoke()` call. */
export type HarnessEvent = HarnessEventBody & { seq: number };

/** An event after the executor's wrapper has said which call produced it. */
export type HarnessEventStamp = { attempt: number; invocationId: string };
export type StampedHarnessEvent = HarnessEvent & HarnessEventStamp;

export type HarnessEventSink = (event: HarnessEvent) => void;

/**
 * The adapter's side: returns an `emit` that numbers each event and hands it
 * to `onEvent`. Create one per `invoke()` call.
 *
 * A throw from the consumer is caught and dropped. A billed harness call must
 * not fail because a journal writer threw, and the runner calls this from its
 * stdout drain, where a throw would reject the whole spawn. The dropped event
 * keeps its `seq`, so the gap is visible to whoever reads the rest.
 */
export function createHarnessEventEmitter(onEvent: HarnessEventSink): (body: HarnessEventBody) => void {
  let seq = 0;
  return (body) => {
    const event = { ...body, seq: seq++ } as HarnessEvent;
    try {
      onEvent(event);
    } catch {
      // Dropped by design (see above).
    }
  };
}

/**
 * The executor's side: wraps `sink` so every event of ONE `invoke()` call is
 * stamped with `attempt` and a freshly minted `invocationId`. Call it once per
 * `invoke()`, maker and critic alike, and pass `onEvent` on the invocation.
 * `invocationId` is returned so the call's journal span can carry it too.
 */
export function stampHarnessEvents(
  sink: (event: StampedHarnessEvent) => void,
  attempt: number,
): { invocationId: string; onEvent: HarnessEventSink } {
  const invocationId = randomUUID();
  return {
    invocationId,
    onEvent: (event) => sink({ ...event, attempt, invocationId }),
  };
}
