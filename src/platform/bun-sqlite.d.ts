// Core-compilation stub for the host sqlite module, wired up via tsconfig
// "paths" so the generic core can name the dynamic import without loading
// any platform type package. Only the seam slice endGO calls is declared.
// The scoped platform conformance program overrides "paths" and checks the
// real module types against the same seam. This file is a type-only stub:
// it emits nothing and ships nothing.
import type { SqliteDatabaseConstructor } from './seams.js';

export const Database: SqliteDatabaseConstructor;
