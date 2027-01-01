/**
 * Bundle+redeploy host: the endpoint package is bundled into the
 * Worker at build time — no runtime loading, no Dynamic Worker
 * Loader, no paid-plan dependency. The SDEP ceremony maps onto
 * Workers Versions (see ../bundle-redeploy.sh and ../README.md):
 * versions upload = STAGE, preview URL = practice, versions deploy
 * @100% = PROMOTE, rollback = big hook.
 *
 * Swap the import for your package's entry module. A package may
 * bundle endGO itself; this sample is dependency-free.
 */
// @ts-expect-error plain-JS package module, no type declarations
import notesPackage from '../packages/notes/entry.js';

export default notesPackage as {
  fetch(request: Request, env: unknown, ctx: unknown): Promise<Response>;
};
