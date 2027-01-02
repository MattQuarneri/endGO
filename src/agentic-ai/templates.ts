/**
 * endGO Agentic AI contexts, templates, and FILE resources (design §7).
 *
 * Context + Template are setup/config declared in the KIND: named,
 * versioned, rendered per run. FILE = "Formally Identified Logical
 * Entities" (Matthew, 2027-01-02): static resources endpoint functions
 * generate or source, with a formal ID, content hash, and media type,
 * immutable once registered.
 *
 * Template rendering is single-pass: substituted values are never
 * re-scanned, so a variable value containing `{{other}}` is data, not
 * a template (injection guard). Undeclared/missing variables fail
 * closed, naming the variable.
 */
import {
  aiFail,
  sha256Hex,
  type ChatMessage,
} from './core.js';

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const VARIABLE_RE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*$/;
const MEDIA_TYPE_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*(?:\s*;\s*[a-z0-9-]+=[^;\s]+)*$/i;

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}
function clone<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

// ---------------------------------------------------------------------------
// FILE resources
// ---------------------------------------------------------------------------

export type FileSource = 'generated' | 'sourced';

export interface FileResource {
  /** Formal ID: endgo-file:<name>@v<version> */
  id: string;
  name: string;
  version: number;
  mediaType: string;
  contentHash: string;
  bytes: number;
  source: FileSource;
  createdAt: string;
}

export interface StoredFile extends FileResource {
  content: string;
}

/** Store seam: the shipped implementation is in-memory (design §9). */
export interface FileStore {
  get(id: string): Promise<StoredFile | undefined>;
  put(file: StoredFile): Promise<void>;
  list(): Promise<FileResource[]>;
}

export class InMemoryFileStore implements FileStore {
  private readonly files = new Map<string, StoredFile>();
  async get(id: string): Promise<StoredFile | undefined> {
    const file = this.files.get(id);
    return file ? clone(file) : undefined;
  }
  async put(file: StoredFile): Promise<void> {
    this.files.set(file.id, clone(file));
  }
  async list(): Promise<FileResource[]> {
    return [...this.files.values()].map(({ content: _content, ...meta }) => clone(meta));
  }
}

export function fileId(name: string, version: number): string {
  return `endgo-file:${name}@v${version}`;
}

export interface FileRegistryOptions {
  store?: FileStore;
  /** Shipped default 4 MiB (policy.maxFileBytes in the gateway). */
  maxFileBytes?: number;
  now?: () => number;
}

export class FileRegistry {
  private readonly store: FileStore;
  private readonly maxFileBytes: number;
  private readonly nowFn: () => number;

  constructor(options: FileRegistryOptions = {}) {
    this.store = options.store ?? new InMemoryFileStore();
    this.maxFileBytes = options.maxFileBytes ?? 4 * 1024 * 1024;
    if (!Number.isInteger(this.maxFileBytes) || this.maxFileBytes < 1024) {
      aiFail('POLICY_INVALID', 'maxFileBytes must be an integer of at least 1024');
    }
    this.nowFn = options.now ?? Date.now;
  }

  async register(input: {
    name: string;
    version: number;
    mediaType: string;
    content: string;
    source: FileSource;
  }): Promise<FileResource> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      aiFail('INVALID_PARAMS', 'file registration must be an object');
    }
    for (const key of Object.keys(input)) {
      if (!['name', 'version', 'mediaType', 'content', 'source'].includes(key)) {
        aiFail('INVALID_PARAMS', `unknown file field '${key}'`);
      }
    }
    if (typeof input.name !== 'string' || !NAME_RE.test(input.name) || input.name.includes('..')) {
      aiFail('INVALID_PARAMS', 'file name must be a short identifier (no path separators)');
    }
    if (!Number.isInteger(input.version) || input.version < 1 || input.version > 1_000_000) {
      aiFail('INVALID_PARAMS', 'file version must be a positive integer');
    }
    if (typeof input.mediaType !== 'string' || !MEDIA_TYPE_RE.test(input.mediaType)) {
      aiFail('INVALID_PARAMS', 'file mediaType must be a media type like text/plain');
    }
    if (typeof input.content !== 'string') {
      aiFail('INVALID_PARAMS', 'file content must be a string (text resources in this slice)');
    }
    if (input.source !== 'generated' && input.source !== 'sourced') {
      aiFail('INVALID_PARAMS', "file source must be 'generated' | 'sourced'");
    }
    const bytes = byteLength(input.content);
    if (bytes > this.maxFileBytes) {
      aiFail('FILE_TOO_LARGE', `file content is ${bytes} bytes; cap is ${this.maxFileBytes}`, 413);
    }
    const id = fileId(input.name, input.version);
    const contentHash = await sha256Hex(input.content);
    const existing = await this.store.get(id);
    if (existing) {
      if (existing.contentHash === contentHash && existing.mediaType === input.mediaType) {
        const { content: _content, ...meta } = existing;
        return clone(meta); // idempotent re-registration
      }
      aiFail(
        'FILE_CONFLICT',
        `${id} is already registered with different content; FILEs are immutable — register a new version`,
        409,
      );
    }
    const stored: StoredFile = {
      id,
      name: input.name,
      version: input.version,
      mediaType: input.mediaType,
      contentHash,
      bytes,
      source: input.source,
      createdAt: new Date(this.nowFn()).toISOString(),
      content: input.content,
    };
    await this.store.put(stored);
    const { content: _content, ...meta } = stored;
    return clone(meta);
  }

  async get(id: string): Promise<StoredFile> {
    if (typeof id !== 'string' || !/^endgo-file:[A-Za-z0-9][A-Za-z0-9._-]{0,127}@v\d{1,7}$/.test(id)) {
      aiFail('INVALID_PARAMS', 'file id must be endgo-file:<name>@v<version>');
    }
    const file = await this.store.get(id);
    if (!file) aiFail('FILE_NOT_FOUND', `no FILE registered as ${id}`, 404);
    return clone(file!);
  }

  async list(): Promise<FileResource[]> {
    const files = await this.store.list();
    return files.sort((a, b) => a.id.localeCompare(b.id));
  }
}

export function createFileRegistry(options: FileRegistryOptions = {}): FileRegistry {
  return new FileRegistry(options);
}

// ---------------------------------------------------------------------------
// Contexts + templates
// ---------------------------------------------------------------------------

export interface TemplateVariable {
  name: string;
  required?: boolean;
  default?: string;
}

export interface PromptTemplate {
  id: string;
  version: number;
  /** Model alias the rendered prompt runs on. */
  model: string;
  system?: string;
  user: string;
  variables: TemplateVariable[];
  contextId?: string;
}

export interface PromptContext {
  id: string;
  version: number;
  system?: string;
  /** FILE IDs whose contents join the system prompt, with provenance. */
  fileIds: string[];
  defaults: Record<string, string>;
}

export interface RenderedPrompt {
  model: string;
  messages: ChatMessage[];
  templateId: string;
  templateVersion: number;
  contextId?: string;
  contextVersion?: number;
  fileRefs: { id: string; contentHash: string }[];
}

const PLACEHOLDER_RE = /\{\{\s*([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*)\s*\}\}/g;

function placeholdersIn(text: string): string[] {
  return [...text.matchAll(PLACEHOLDER_RE)].map((m) => m[1]);
}

function renderText(
  text: string,
  values: Map<string, string>,
  where: string,
): string {
  // Single pass over the template text: replacement values are inserted
  // literally and never re-scanned for placeholders.
  return text.replace(PLACEHOLDER_RE, (_whole, name: string) => {
    const value = values.get(name);
    if (value === undefined) {
      aiFail('TEMPLATE_VARIABLE_MISSING', `${where} needs variable '${name}' (no value, no default)`);
    }
    return value!;
  });
}

export interface TemplateRegistryOptions {
  files?: FileRegistry;
  /** Shipped default 256 KiB (policy.maxTemplateBytes in the gateway). */
  maxTemplateBytes?: number;
}

export class TemplateRegistry {
  private readonly templates = new Map<string, PromptTemplate>();
  private readonly contexts = new Map<string, PromptContext>();
  private readonly files?: FileRegistry;
  private readonly maxTemplateBytes: number;

  constructor(options: TemplateRegistryOptions = {}) {
    this.files = options.files;
    this.maxTemplateBytes = options.maxTemplateBytes ?? 256 * 1024;
    if (!Number.isInteger(this.maxTemplateBytes) || this.maxTemplateBytes < 1024) {
      aiFail('POLICY_INVALID', 'maxTemplateBytes must be an integer of at least 1024');
    }
  }

  registerTemplate(input: PromptTemplate): PromptTemplate {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      aiFail('INVALID_PARAMS', 'template must be an object');
    }
    for (const key of Object.keys(input)) {
      if (!['id', 'version', 'model', 'system', 'user', 'variables', 'contextId'].includes(key)) {
        aiFail('INVALID_PARAMS', `unknown template field '${key}'`);
      }
    }
    if (typeof input.id !== 'string' || !NAME_RE.test(input.id)) {
      aiFail('INVALID_PARAMS', 'template id must be a short identifier');
    }
    if (!Number.isInteger(input.version) || input.version < 1) {
      aiFail('INVALID_PARAMS', 'template version must be a positive integer');
    }
    if (typeof input.model !== 'string' || !NAME_RE.test(input.model)) {
      aiFail('INVALID_PARAMS', 'template model must be a model alias');
    }
    if (typeof input.user !== 'string' || !input.user) {
      aiFail('INVALID_PARAMS', 'template user prompt is required');
    }
    if (input.system !== undefined && typeof input.system !== 'string') {
      aiFail('INVALID_PARAMS', 'template system must be a string');
    }
    if (input.contextId !== undefined &&
        (typeof input.contextId !== 'string' || !NAME_RE.test(input.contextId))) {
      aiFail('INVALID_PARAMS', 'template contextId must be a context id');
    }
    const totalBytes = byteLength(input.user) + byteLength(input.system ?? '');
    if (totalBytes > this.maxTemplateBytes) {
      aiFail('TEMPLATE_TOO_LARGE', `template body is ${totalBytes} bytes; cap is ${this.maxTemplateBytes}`, 413);
    }
    if (!Array.isArray(input.variables) || input.variables.length > 128) {
      aiFail('INVALID_PARAMS', 'template variables must be an array of at most 128 declarations');
    }
    const declared = new Map<string, TemplateVariable>();
    for (const variable of input.variables) {
      if (!variable || typeof variable !== 'object' || Array.isArray(variable)) {
        aiFail('INVALID_PARAMS', 'template variable declarations must be objects');
      }
      for (const key of Object.keys(variable)) {
        if (!['name', 'required', 'default'].includes(key)) {
          aiFail('INVALID_PARAMS', `unknown template variable field '${key}'`);
        }
      }
      if (typeof variable.name !== 'string' || !VARIABLE_RE.test(variable.name)) {
        aiFail('INVALID_PARAMS', `template variable name '${String(variable.name)}' is invalid`);
      }
      if (declared.has(variable.name)) {
        aiFail('INVALID_PARAMS', `duplicate template variable '${variable.name}'`);
      }
      if (variable.required !== undefined && typeof variable.required !== 'boolean') {
        aiFail('INVALID_PARAMS', `variable '${variable.name}'.required must be a boolean`);
      }
      if (variable.default !== undefined && typeof variable.default !== 'string') {
        aiFail('INVALID_PARAMS', `variable '${variable.name}'.default must be a string`);
      }
      declared.set(variable.name, { ...variable });
    }
    for (const text of [input.system ?? '', input.user]) {
      for (const name of placeholdersIn(text)) {
        if (!declared.has(name)) {
          aiFail(
            'TEMPLATE_VARIABLE_UNDECLARED',
            `template '${input.id}' uses {{${name}}} but does not declare it (fail closed at registration)`,
          );
        }
      }
    }
    const key = `${input.id}@v${input.version}`;
    const existing = this.templates.get(key);
    const stored: PromptTemplate = clone({
      ...input,
      variables: [...declared.values()],
    });
    if (existing) {
      if (JSON.stringify(existing) === JSON.stringify(stored)) return clone(existing);
      aiFail(
        'TEMPLATE_CONFLICT',
        `template ${key} is already registered with different content; templates are versioned — register a new version`,
        409,
      );
    }
    this.templates.set(key, stored);
    return clone(stored);
  }

  registerContext(input: PromptContext): PromptContext {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      aiFail('INVALID_PARAMS', 'context must be an object');
    }
    for (const key of Object.keys(input)) {
      if (!['id', 'version', 'system', 'fileIds', 'defaults'].includes(key)) {
        aiFail('INVALID_PARAMS', `unknown context field '${key}'`);
      }
    }
    if (typeof input.id !== 'string' || !NAME_RE.test(input.id)) {
      aiFail('INVALID_PARAMS', 'context id must be a short identifier');
    }
    if (!Number.isInteger(input.version) || input.version < 1) {
      aiFail('INVALID_PARAMS', 'context version must be a positive integer');
    }
    if (input.system !== undefined && typeof input.system !== 'string') {
      aiFail('INVALID_PARAMS', 'context system must be a string');
    }
    if (byteLength(input.system ?? '') > this.maxTemplateBytes) {
      aiFail('TEMPLATE_TOO_LARGE', 'context system exceeds the template byte cap', 413);
    }
    if (!Array.isArray(input.fileIds) || input.fileIds.length > 64 ||
        input.fileIds.some((f) => typeof f !== 'string')) {
      aiFail('INVALID_PARAMS', 'context fileIds must be an array of FILE ids');
    }
    if (!input.defaults || typeof input.defaults !== 'object' || Array.isArray(input.defaults) ||
        Object.entries(input.defaults).some(
          ([k, v]) => !VARIABLE_RE.test(k) || typeof v !== 'string',
        )) {
      aiFail('INVALID_PARAMS', 'context defaults must map variable names to strings');
    }
    const key = `${input.id}@v${input.version}`;
    const existing = this.contexts.get(key);
    const stored: PromptContext = clone(input);
    if (existing) {
      if (JSON.stringify(existing) === JSON.stringify(stored)) return clone(existing);
      aiFail(
        'CONTEXT_CONFLICT',
        `context ${key} is already registered with different content; contexts are versioned — register a new version`,
        409,
      );
    }
    this.contexts.set(key, stored);
    return clone(stored);
  }

  /** Latest version when version is omitted. */
  getTemplate(id: string, version?: number): PromptTemplate {
    const found = this.lookup(this.templates, id, version);
    if (!found) {
      aiFail('TEMPLATE_NOT_FOUND', `no template '${id}'${version ? `@v${version}` : ''} registered`, 404);
    }
    return clone(found!);
  }

  getContext(id: string, version?: number): PromptContext {
    const found = this.lookup(this.contexts, id, version);
    if (!found) {
      aiFail('CONTEXT_NOT_FOUND', `no context '${id}'${version ? `@v${version}` : ''} registered`, 404);
    }
    return clone(found!);
  }

  private lookup<T extends { id: string; version: number }>(
    map: Map<string, T>,
    id: string,
    version?: number,
  ): T | undefined {
    if (version !== undefined) return map.get(`${id}@v${version}`);
    let best: T | undefined;
    for (const entry of map.values()) {
      if (entry.id === id && (!best || entry.version > best.version)) best = entry;
    }
    return best;
  }

  listTemplates(): PromptTemplate[] {
    return [...this.templates.values()]
      .sort((a, b) => `${a.id}@v${a.version}`.localeCompare(`${b.id}@v${b.version}`))
      .map((t) => clone(t));
  }

  listContexts(): PromptContext[] {
    return [...this.contexts.values()]
      .sort((a, b) => `${a.id}@v${a.version}`.localeCompare(`${b.id}@v${b.version}`))
      .map((c) => clone(c));
  }

  /**
   * Render a template (with its context, when declared) into KIND
   * messages. Variable precedence: provided > event > context defaults
   * > template defaults. Event fields are exposed only as declared
   * `event.*` variables.
   */
  async render(input: {
    templateId: string;
    templateVersion?: number;
    variables?: Record<string, string | number | boolean>;
    event?: Record<string, unknown>;
  }): Promise<RenderedPrompt> {
    const template = this.getTemplate(input.templateId, input.templateVersion);
    const context = template.contextId ? this.getContext(template.contextId) : undefined;
    const declared = new Map(template.variables.map((v) => [v.name, v]));
    const provided = input.variables ?? {};
    if (!provided || typeof provided !== 'object' || Array.isArray(provided)) {
      aiFail('INVALID_PARAMS', 'variables must be an object');
    }
    for (const [name, value] of Object.entries(provided)) {
      if (!declared.has(name)) {
        aiFail('TEMPLATE_VARIABLE_UNDECLARED', `variable '${name}' is not declared by template '${template.id}'`);
      }
      if (!['string', 'number', 'boolean'].includes(typeof value)) {
        aiFail('INVALID_PARAMS', `variable '${name}' must be a string, number, or boolean`);
      }
    }
    const values = new Map<string, string>();
    for (const variable of template.variables) {
      if (variable.default !== undefined) values.set(variable.name, variable.default);
    }
    if (context) {
      for (const [name, value] of Object.entries(context.defaults)) {
        if (declared.has(name)) values.set(name, value);
      }
    }
    if (input.event !== undefined) {
      if (!input.event || typeof input.event !== 'object' || Array.isArray(input.event)) {
        aiFail('INVALID_PARAMS', 'event must be an object');
      }
      for (const variable of template.variables) {
        if (!variable.name.startsWith('event.')) continue;
        const field = variable.name.slice('event.'.length);
        const raw = (input.event as Record<string, unknown>)[field];
        if (raw !== undefined && ['string', 'number', 'boolean'].includes(typeof raw)) {
          values.set(variable.name, String(raw));
        }
      }
    }
    for (const [name, value] of Object.entries(provided)) {
      values.set(name, String(value));
    }
    for (const variable of template.variables) {
      if (variable.required && !values.has(variable.name)) {
        aiFail('TEMPLATE_VARIABLE_MISSING', `template '${template.id}' requires variable '${variable.name}'`);
      }
    }

    const messages: ChatMessage[] = [];
    const fileRefs: { id: string; contentHash: string }[] = [];
    const systemParts: string[] = [];
    if (context?.system) systemParts.push(context.system);
    if (context && context.fileIds.length) {
      if (!this.files) {
        aiFail('CONTEXT_FILES_UNAVAILABLE', `context '${context.id}' references FILEs but no file registry is wired`, 503);
      }
      for (const id of context.fileIds) {
        const file = await this.files!.get(id); // fail closed if missing
        fileRefs.push({ id: file.id, contentHash: file.contentHash });
        systemParts.push(
          `--- FILE ${file.id} (sha256:${file.contentHash}, ${file.mediaType}) ---\n${file.content}`,
        );
      }
    }
    if (template.system) {
      systemParts.push(renderText(template.system, values, `template '${template.id}' system`));
    }
    if (systemParts.length) {
      messages.push({ role: 'system', content: systemParts.join('\n\n') });
    }
    messages.push({
      role: 'user',
      content: renderText(template.user, values, `template '${template.id}'`),
    });
    return {
      model: template.model,
      messages,
      templateId: template.id,
      templateVersion: template.version,
      ...(context ? { contextId: context.id, contextVersion: context.version } : {}),
      fileRefs,
    };
  }
}

export function createTemplateRegistry(
  options: TemplateRegistryOptions = {},
): TemplateRegistry {
  return new TemplateRegistry(options);
}
