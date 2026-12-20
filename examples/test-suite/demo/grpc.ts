/**
 * gRPC demo: connect-style JSON transcoding at /grpc/:service/:method.
 *
 * Native gRPC needs HTTP/2 trailers; the capability manifest says
 * whether this target has them. Where it does not (Bun, Deno, Workers),
 * grpc-web/connect transcoding onto the same handler logic is the
 * honest mode — which is what this endpoint implements, reporting the
 * mode and grpc-status on every response. Step (c) of the capability
 * design (native binding) slots in behind this same surface.
 */
import type { endGO } from '../../../src/index.js';
import type { CapabilityManifest } from '../../../src/capabilities.js';
import { listNotes, getNote, createNote } from './domain.js';

type Method = (input: Record<string, unknown>) => unknown;

const services: Record<string, Record<string, Method>> = {
  'demo.Notes': {
    ListNotes: () => ({ notes: listNotes() }),
    GetNote: (input) => {
      const note = getNote(String(input.id ?? ''));
      if (!note) throw Object.assign(new Error('note not found'), { grpcStatus: 5 }); // NOT_FOUND
      return { note };
    },
    CreateNote: (input) => ({ note: createNote(input as { title: string; body?: string }) }),
  },
};

export function mountGrpcDemo(app: endGO, manifest: CapabilityManifest): void {
  app.end('/grpc/:service/:method', {
    POST: async ({ request, server }) => {
      const { service, method } = request.resolved.params;
      const fn = services[service]?.[method];
      // This endpoint always serves connect transcoding; whether the
      // target could also do native is a separate fact, not the mode.
      const mode = 'connect-transcoding';
      const nativeAvailable = String(manifest.transports.grpc.modes.includes('native'));
      if (!fn) {
        return new Response(JSON.stringify({ code: 'unimplemented', message: `unknown method ${service}/${method}` }), {
          status: 404,
          headers: { 'content-type': 'application/json', 'grpc-status': '12', 'x-grpc-mode': mode, 'x-grpc-native-available': nativeAvailable },
        });
      }
      try {
        const input = await request.resolved.body?.json<Record<string, unknown>>()
          .catch(() => { throw Object.assign(new Error('malformed JSON body'), { grpcStatus: 3 }); }) ?? {};
        const result = fn(input);
        return new Response(JSON.stringify(result), {
          status: 200,
          headers: { 'content-type': 'application/json', 'grpc-status': '0', 'x-grpc-mode': mode, 'x-grpc-native-available': nativeAvailable },
        });
      } catch (err) {
        const status = (err as { grpcStatus?: number }).grpcStatus ?? 13; // INTERNAL
        const code = status === 5 ? 'not_found' : status === 3 ? 'invalid_argument' : 'internal';
        return new Response(JSON.stringify({ code, message: err instanceof Error ? err.message : String(err) }), {
          status: status === 5 ? 404 : status === 3 ? 400 : 500,
          headers: { 'content-type': 'application/json', 'grpc-status': String(status), 'x-grpc-mode': mode, 'x-grpc-native-available': nativeAvailable },
        });
      }
    },
  });
}
