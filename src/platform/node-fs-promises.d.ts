// Core-compilation stub for the host fs/promises module, wired up via
// tsconfig "paths" so the generic core can name the dynamic import without
// loading any platform type package. Only the seam slice endGO calls is
// declared. The scoped platform conformance program overrides "paths" and
// checks the real module types against the same seam. This file is a
// type-only stub: it emits nothing and ships nothing.
import type { FsPromisesLike } from './seams.js';

export const open: FsPromisesLike['open'];
export const readFile: FsPromisesLike['readFile'];
export const appendFile: FsPromisesLike['appendFile'];
