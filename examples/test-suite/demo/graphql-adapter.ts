/**
 * GraphQL adapter: maps GraphQL fields onto endGO endpoint handler logic.
 *
 * endGO has no GraphQL builtin; this adapter is the bridge. A schema is
 * a map of field name -> resolver function (the same handler functions
 * REST/MCP/gRPC call). The adapter parses a query/mutation document,
 * executes top-level fields through their resolvers, and projects the
 * selection set onto the results — the endpoint event-handler logic
 * stays transport-blind, GraphQL becomes one more binding.
 *
 * Deliberately small: fields, arguments (string/int/float/bool/null,
 * $variables), nested selection sets, aliases. No fragments, directives,
 * or introspection — those are the promotion path if this graduates
 * from demo adapter to src/ builtin.
 */
export type Resolver = (args: Record<string, unknown>) => unknown | Promise<unknown>;

export interface GraphQLSchema {
  readonly query: Readonly<Record<string, Resolver>>;
  readonly mutation?: Readonly<Record<string, Resolver>>;
}

interface FieldNode {
  readonly name: string;
  readonly alias?: string;
  readonly args: Record<string, unknown>;
  readonly selection: FieldNode[];
}

class Parser {
  private pos = 0;
  constructor(private readonly src: string, private readonly variables: Record<string, unknown>) {}

  private skip(): void {
    while (this.pos < this.src.length && /[\s,]/.test(this.src[this.pos])) this.pos++;
    if (this.src[this.pos] === '#') {
      while (this.pos < this.src.length && this.src[this.pos] !== '\n') this.pos++;
      this.skip();
    }
  }
  private peek(): string { this.skip(); return this.src[this.pos] ?? ''; }
  private expect(ch: string): void {
    this.skip();
    if (this.src[this.pos] !== ch) throw new Error(`GraphQL parse: expected '${ch}' at ${this.pos}`);
    this.pos++;
  }
  private name(): string {
    this.skip();
    const m = /^[_A-Za-z][_0-9A-Za-z]*/.exec(this.src.slice(this.pos));
    if (!m) throw new Error(`GraphQL parse: expected name at ${this.pos}`);
    this.pos += m[0].length;
    return m[0];
  }
  private value(): unknown {
    this.skip();
    const ch = this.src[this.pos];
    if (ch === '"') {
      // Scan honoring backslash escapes, then let JSON.parse unescape.
      let i = this.pos + 1;
      while (i < this.src.length && this.src[i] !== '"') {
        if (this.src[i] === '\\') i++;
        i++;
      }
      if (i >= this.src.length) throw new Error('GraphQL parse: unterminated string');
      const raw = this.src.slice(this.pos, i + 1);
      this.pos = i + 1;
      try { return JSON.parse(raw); } catch { throw new Error('GraphQL parse: invalid string escape'); }
    }
    if (ch === '[') {
      this.expect('[');
      const out: unknown[] = [];
      while (this.peek() !== ']') out.push(this.value());
      this.expect(']');
      return out;
    }
    if (ch === '{') {
      this.expect('{');
      const out: Record<string, unknown> = {};
      while (this.peek() !== '}') {
        const key = this.name();
        this.expect(':');
        out[key] = this.value();
      }
      this.expect('}');
      return out;
    }
    if (ch === '$') {
      this.pos++;
      return this.variables[this.name()];
    }
    const m = /^-?\d+(\.\d+)?/.exec(this.src.slice(this.pos));
    if (m) {
      this.pos += m[0].length;
      return m[1] ? parseFloat(m[0]) : parseInt(m[0], 10);
    }
    const word = this.name();
    if (word === 'true') return true;
    if (word === 'false') return false;
    if (word === 'null') return null;
    return word; // enum-ish bare word
  }
  private args(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    if (this.peek() !== '(') return out;
    this.expect('(');
    while (this.peek() !== ')') {
      const key = this.name();
      this.expect(':');
      out[key] = this.value();
    }
    this.expect(')');
    return out;
  }
  private selectionSet(): FieldNode[] {
    this.expect('{');
    const fields: FieldNode[] = [];
    while (this.peek() !== '}') {
      let name = this.name();
      let alias: string | undefined;
      if (this.peek() === ':') {
        this.expect(':');
        alias = name;
        name = this.name();
      }
      const args = this.args();
      const selection = this.peek() === '{' ? this.selectionSet() : [];
      fields.push({ name, alias, args, selection });
    }
    this.expect('}');
    return fields;
  }
  document(): { operation: 'query' | 'mutation'; fields: FieldNode[] } {
    let operation: 'query' | 'mutation' = 'query';
    if (this.peek() !== '{') {
      const kw = this.name();
      if (kw !== 'query' && kw !== 'mutation') throw new Error(`GraphQL parse: unknown operation '${kw}'`);
      operation = kw;
      if (this.peek() !== '{' && this.peek() !== '(') this.name(); // operation name
      if (this.peek() === '(') { // variable definitions: skip balanced parens
        let depth = 0;
        do {
          const ch = this.src[this.pos++];
          if (ch === '(') depth++;
          if (ch === ')') depth--;
        } while (depth > 0 && this.pos < this.src.length);
      }
    }
    return { operation, fields: this.selectionSet() };
  }
}

function project(value: unknown, selection: FieldNode[]): unknown {
  if (selection.length === 0) return value;
  if (Array.isArray(value)) return value.map((v) => project(v, selection));
  if (value === null || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const field of selection) {
    out[field.alias ?? field.name] = project(
      (value as Record<string, unknown>)[field.name],
      field.selection,
    );
  }
  return out;
}

export async function executeGraphQL(
  schema: GraphQLSchema,
  document: string,
  variables: Record<string, unknown> = {},
): Promise<{ data?: Record<string, unknown>; errors?: { message: string }[] }> {
  try {
    const { operation, fields } = new Parser(document, variables).document();
    const resolvers = operation === 'mutation' ? (schema.mutation ?? {}) : schema.query;
    // Validate the whole document before executing anything: a mutation
    // must not half-apply because a later field was unknown, and two
    // fields must not silently overwrite one response key.
    const seen = new Set<string>();
    for (const field of fields) {
      const key = field.alias ?? field.name;
      if (seen.has(key)) throw new Error(`GraphQL validation: duplicate response key "${key}"`);
      seen.add(key);
      if (field.name !== '__typename' && !resolvers[field.name]) {
        throw new Error(`Cannot query field "${field.name}" on ${operation} root`);
      }
    }
    const data: Record<string, unknown> = {};
    for (const field of fields) {
      if (field.name === '__typename') {
        data[field.alias ?? field.name] = operation === 'mutation' ? 'Mutation' : 'Query';
        continue;
      }
      data[field.alias ?? field.name] = project(await resolvers[field.name](field.args), field.selection);
    }
    return { data };
  } catch (err) {
    return { errors: [{ message: err instanceof Error ? err.message : String(err) }] };
  }
}
