/**
 * RESTful API demo: /api/notes CRUD.
 *
 * Shows builtin middleware composed on a route group: cors,
 * secureHeaders, requestId (observability), and validate with a
 * Standard Schema on the create endpoint.
 */
import type { endGO } from '../../../src/index.js';
import { cors, secureHeaders, requestId, validate, getValidated, type StandardSchemaV1 } from '../../../src/builtins/index.js';
import { listNotes, getNote, createNote, deleteNote } from './domain.js';

const createNoteSchema: StandardSchemaV1<{ title: string; body?: string }> = {
  '~standard': {
    version: 1,
    vendor: 'endgo-demo',
    validate(value) {
      const v = value as { title?: unknown; body?: unknown } | null;
      if (!v || typeof v.title !== 'string' || v.title.trim() === '') {
        return { issues: [{ message: 'title is required' }] };
      }
      return { value: { title: v.title, body: typeof v.body === 'string' ? v.body : undefined } };
    },
  },
};

export function mountRestDemo(app: endGO): void {
  app.mid('/api/*', cors(), secureHeaders(), requestId());

  app.end('/api/notes', {
    GET: ({ server }) => server.reply(200, { notes: listNotes() }),
    POST: async (context) => {
      const input = getValidated(context.request)?.json as { title: string; body?: string } | undefined
        ?? await context.request.resolved.body?.json<{ title: string; body?: string }>();
      const note = createNote(input!);
      return context.server.reply(201, { note });
    },
  });
  // Validation middleware scoped to note creation (POST only).
  const validateCreate = validate({ json: createNoteSchema });
  app.mid('/api/notes', async (context, next) =>
    context.request.resolved.method === 'POST' ? validateCreate(context, next) : next());

  app.end('/api/notes/:id', {
    GET: ({ request, server }) => {
      const note = getNote(request.resolved.params.id);
      return note
        ? server.reply(200, { note })
        : server.reply(404, { error: 'note not found' });
    },
    DELETE: ({ request, server }) => {
      return deleteNote(request.resolved.params.id)
        ? server.reply(200, { deleted: true })
        : server.reply(404, { error: 'note not found' });
    },
  });
}
