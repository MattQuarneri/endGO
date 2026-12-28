/**
 * `endgo/ws` — portable WebSocket shell over the Unified Event Model.
 * Explicit subpath export; never imported by the root `endgo` entry.
 */
export {
  StreamMultiplexer,
  adaptWebSocket,
  WS_PENDING_DEFAULTS,
  type WsAdaptOptions,
  type WsAttachOptions,
  type WsSocket,
} from './multiplexer.js';
export {
  evaluateStreamPolicy,
  type StreamAllocation,
  type StreamStats,
} from './policy.js';
export {
  vendorEndgoFrameCodec,
  framePayloadBytes,
  replyFrame,
  errorFrame,
  type WsFrame,
  type WsFrameCodec,
} from './envelope.js';
