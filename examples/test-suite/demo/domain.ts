/**
 * Demo domain: one notes service, four bindings.
 *
 * REST, MCP, gRPC (connect-style transcoding), and GraphQL all call
 * these same handler functions. That is the educational point of the
 * demo: in endGO the handler logic is transport-blind; each protocol
 * is a binding onto it, chosen per deployment by the capability
 * manifest.
 */
export interface Note {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly createdAt: string;
}

const notes = new Map<string, Note>();
let seq = 0;

export function listNotes(): Note[] {
  return [...notes.values()];
}

export function getNote(id: string): Note | undefined {
  return notes.get(id);
}

export function createNote(input: { title: string; body?: string }): Note {
  // Validation lives in the domain handler, not in one binding: REST's
  // validate middleware is a nicer error, but MCP/gRPC/GraphQL callers
  // must not be able to create a title-less note by choosing a protocol.
  if (!input || typeof input.title !== 'string' || input.title.trim() === '') {
    throw Object.assign(new Error('title is required'), { grpcStatus: 3 }); // INVALID_ARGUMENT
  }
  if (input.body !== undefined && typeof input.body !== 'string') {
    throw Object.assign(new Error('body must be a string'), { grpcStatus: 3 });
  }
  const note: Note = {
    id: `note-${++seq}`,
    title: input.title,
    body: input.body ?? '',
    createdAt: new Date().toISOString(),
  };
  notes.set(note.id, note);
  return note;
}

export function deleteNote(id: string): boolean {
  return notes.delete(id);
}

/** Seed one note so every binding has something to show on first load. */
export function seedDemo(): void {
  if (notes.size === 0) {
    createNote({
      title: 'Welcome to the endGO demo',
      body: 'This note is reachable via REST, MCP, gRPC, and GraphQL — same handler, four bindings.',
    });
  }
}
