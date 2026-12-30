/**
 * Sample deployment packages: a general RESTful notes API, v1 and v2.
 *
 * Each package is endpoints + middleware bundled as files. The file
 * contents below are what a client uploads; the manager hashes,
 * verifies, loads, and stages them (manager.ts). Package code is
 * self-contained JS: relative imports between package files, and the
 * host injects the `endGO` class into createHandler(host).
 *
 * v2 changes entry.js + notes.js (notes gain a `summary` field,
 * health advertises it) and leaves middleware.js byte-identical —
 * so the v1 -> v2 upload diff is exactly those two files.
 */
import { buildPackage, type DeploymentPackage } from './manager.js';

const MIDDLEWARE_JS = `// Package middleware: stamps every response with the package
// version serving it and a request id (echoed if the caller sent one).
export function packageMiddleware(versionLabel) {
  return async (context, next) => {
    const response = await next();
    const headers = new Headers(response.headers);
    headers.set('x-package-version', versionLabel);
    headers.set(
      'x-request-id',
      context.request.resolved.headers.get('x-request-id') ?? crypto.randomUUID(),
    );
    return new Response(response.body, { status: response.status, headers });
  };
}
`;

function entryJs(versionLabel: string): string {
  return `// Package entry: bundle endpoints + middleware into one handler.
// The host injects the endGO class; the manager calls
// createHandler(host) once for STAGE and once for LIVE, so practice
// traffic never touches live state.
import { packageMiddleware } from './middleware.js';
import { mountNotes } from './notes.js';

const VERSION = '${versionLabel}';

export function createHandler({ endGO }) {
  const app = new endGO();
  app.mid('/api/*', packageMiddleware(VERSION));
  mountNotes(app, VERSION);
  return (request) => app.fetch(request);
}
`;
}

const NOTES_V1_JS = `// Notes API v1: health, list, create, get-by-id.
export function mountNotes(app, version) {
  const notes = new Map();
  let nextId = 1;
  const seed = { id: String(nextId++), title: 'Welcome to the notes API', createdAt: new Date().toISOString() };
  notes.set(seed.id, seed);

  app.end('/api/health', ({ server }) =>
    server.reply(200, { status: 'ok', version }));

  app.end('/api/notes', {
    GET: ({ server }) => server.reply(200, { notes: [...notes.values()] }),
    POST: async ({ request, server }) => {
      const input = await request.resolved.body?.json().catch(() => null);
      if (!input || typeof input.title !== 'string' || input.title.trim() === '') {
        return server.reply(400, { error: 'title is required' });
      }
      const note = {
        id: String(nextId++),
        title: input.title,
        createdAt: new Date().toISOString(),
      };
      notes.set(note.id, note);
      return server.reply(201, { note });
    },
  });

  app.end('/api/notes/:id', {
    GET: ({ request, server }) => {
      const note = notes.get(request.resolved.params.id);
      return note
        ? server.reply(200, { note })
        : server.reply(404, { error: 'note not found' });
    },
  });
}
`;

const NOTES_V2_JS = `// Notes API v2: every note gains a summary (first three words of the
// title); health advertises the feature. This is the behavior change
// the practice performance rehearses before v2 may go live.
export function mountNotes(app, version) {
  const notes = new Map();
  let nextId = 1;
  const summarize = (title) => title.split(/\\s+/).slice(0, 3).join(' ');
  const present = (note) => ({ ...note, summary: summarize(note.title) });
  const seed = { id: String(nextId++), title: 'Welcome to the notes API', createdAt: new Date().toISOString() };
  notes.set(seed.id, seed);

  app.end('/api/health', ({ server }) =>
    server.reply(200, { status: 'ok', version, features: ['summary'] }));

  app.end('/api/notes', {
    GET: ({ server }) => server.reply(200, { notes: [...notes.values()].map(present) }),
    POST: async ({ request, server }) => {
      const input = await request.resolved.body?.json().catch(() => null);
      if (!input || typeof input.title !== 'string' || input.title.trim() === '') {
        return server.reply(400, { error: 'title is required' });
      }
      const note = {
        id: String(nextId++),
        title: input.title,
        createdAt: new Date().toISOString(),
      };
      notes.set(note.id, note);
      return server.reply(201, { note: present(note) });
    },
  });

  app.end('/api/notes/:id', {
    GET: ({ request, server }) => {
      const note = notes.get(request.resolved.params.id);
      return note
        ? server.reply(200, { note: present(note) })
        : server.reply(404, { error: 'note not found' });
    },
  });
}
`;

/**
 * Build a sample package ready to upload. Criteria are declared in
 * the manifest — set in advance, before the practice performance.
 */
export function samplePackage(label: 'v1' | 'v2'): Promise<DeploymentPackage> {
  const versionLabel = label === 'v1' ? '1.0.0' : '2.0.0';
  return buildPackage({
    name: 'notes-api',
    versionLabel,
    entry: 'entry.js',
    files: {
      'entry.js': entryJs(versionLabel),
      'middleware.js': MIDDLEWARE_JS,
      'notes.js': label === 'v1' ? NOTES_V1_JS : NOTES_V2_JS,
    },
    criteria: {
      minRequests: 6,
      maxErrorRate: 0,
      maxP95Ms: 1000,
      requiredChecks: ['health', 'list-notes', 'create-note'],
    },
  });
}
