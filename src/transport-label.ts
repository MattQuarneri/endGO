/**
 * Shell-observed transport labels for HTTP requests.
 *
 * A web-standard Request does not carry its HTTP version, so a shell
 * that terminated HTTP/2 itself (Node serveNode with the http2 option)
 * records the wire truth here, keyed by the exact Request object it
 * hands to app.fetch. The unified HTTP bridge reads it back when
 * building the EndGOEvent, so event.transport is 'http2' instead of
 * an implied 'http1'. This is deliberately not a header: headers are
 * client-claimable, a WeakMap entry is shell-asserted. Runtime- or
 * ingress-terminated HTTP/2 (Bun/Deno/Cloudflare/Fastly fetch surface)
 * exposes no version to the shell, so those events stay labeled
 * 'http1' — an honest-labeling gap, recorded in
 * docs/connection-adapters.design.md §2.2.
 */
import type { TransportKind } from './types.js';

const labels = new WeakMap<Request, TransportKind>();

export function markRequestTransport(request: Request, transport: TransportKind): void {
  labels.set(request, transport);
}

export function requestTransport(request: Request): TransportKind | undefined {
  return labels.get(request);
}
