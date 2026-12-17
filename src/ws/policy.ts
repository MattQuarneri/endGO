/**
 * StreamPolicy evaluator (Unified Event Model §3).
 *
 * Pure function, no sockets: decides multiplex vs dedicated allocation.
 * Thresholds are host-configured — `auto` promotes only past configured
 * thresholds; the runtime invents no parameter defaults.
 */
import type { HandlerSignature, StreamPolicy } from '../types.js';

/** Observed stream statistics for `auto` promotion decisions. */
export interface StreamStats {
  readonly ratePerSec?: number;
  readonly payloadBytes?: number;
  readonly queueDepth?: number;
}

export interface StreamAllocation {
  readonly allocation: 'multiplex' | 'dedicated';
  readonly reason: string;
  /** True when this is a promotion hint from a multiplexed stream. */
  readonly promotionHint?: boolean;
}

/**
 * Evaluates a StreamPolicy for one route/connection.
 * Dedicated is required for ACTOR_STREAM_BIDI, `requiresBackpressure`, or
 * explicit `mode: 'dedicated'`; `auto` promotes past configured thresholds.
 */
export function evaluateStreamPolicy(
  policy: StreamPolicy | undefined,
  stats: StreamStats = {},
  signature?: HandlerSignature
): StreamAllocation {
  if (signature === 'ACTOR_STREAM_BIDI') {
    return { allocation: 'dedicated', reason: 'ACTOR_STREAM_BIDI is stream-pinned' };
  }
  if (!policy) {
    return { allocation: 'multiplex', reason: 'default multiplex' };
  }
  if (policy.mode === 'dedicated') {
    return { allocation: 'dedicated', reason: 'policy mode dedicated' };
  }
  if (policy.requiresBackpressure) {
    return {
      allocation: 'dedicated',
      reason: 'policy requiresBackpressure (head-of-line isolation)',
    };
  }
  if (policy.mode === 'auto') {
    if (
      policy.maxMultiplexPayloadBytes !== undefined &&
      stats.payloadBytes !== undefined &&
      stats.payloadBytes > policy.maxMultiplexPayloadBytes
    ) {
      return {
        allocation: 'dedicated',
        reason: `payload ${stats.payloadBytes}B exceeds maxMultiplexPayloadBytes ${policy.maxMultiplexPayloadBytes}B`,
        promotionHint: true,
      };
    }
    if (
      policy.maxMultiplexRatePerSec !== undefined &&
      stats.ratePerSec !== undefined &&
      stats.ratePerSec > policy.maxMultiplexRatePerSec
    ) {
      return {
        allocation: 'dedicated',
        reason: `rate ${stats.ratePerSec}/s exceeds maxMultiplexRatePerSec ${policy.maxMultiplexRatePerSec}/s`,
        promotionHint: true,
      };
    }
    return { allocation: 'multiplex', reason: 'auto: within configured thresholds' };
  }
  return { allocation: 'multiplex', reason: 'policy mode multiplex' };
}
