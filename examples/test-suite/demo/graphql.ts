/**
 * GraphQL demo: POST /graphql { query, variables }.
 * Fields resolve through the same domain handlers as REST/MCP/gRPC,
 * via the adapter in graphql-adapter.ts.
 */
import type { endGO } from '../../../src/index.js';
import { executeGraphQL, type GraphQLSchema } from './graphql-adapter.js';
import { listNotes, getNote, createNote, deleteNote } from './domain.js';

const schema: GraphQLSchema = {
  query: {
    notes: () => listNotes(),
    note: (args) => getNote(String(args.id ?? '')) ?? null,
  },
  mutation: {
    createNote: (args) => createNote(args as { title: string; body?: string }),
    deleteNote: (args) => deleteNote(String(args.id ?? '')),
  },
};

export function mountGraphQLDemo(app: endGO): void {
  app.end('/graphql', {
    POST: async ({ request, server }) => {
      const body = await request.resolved.body?.json<{
        query?: string;
        variables?: Record<string, unknown>;
      }>().catch(() => undefined);
      if (!body?.query) return server.reply(400, { errors: [{ message: 'query is required' }] });
      const result = await executeGraphQL(schema, body.query, body.variables ?? {});
      return server.reply(result.errors ? 400 : 200, result);
    },
  });
}
