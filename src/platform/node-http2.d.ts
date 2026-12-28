// Core-compilation stub for the host http2 module, wired up via tsconfig
// "paths" so the Node adapter can name its static import without loading
// any platform type package into the generic core. Only the seam slice
// endGO calls is declared. The scoped platform conformance program
// overrides "paths" and checks the real module types against the same
// seam. This file is a type-only stub: it emits nothing and ships nothing.
import type { NodeHttp2ModuleLike } from './seams.js';

export const createServer: NodeHttp2ModuleLike['createServer'];
