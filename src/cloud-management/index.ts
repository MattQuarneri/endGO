/**
 * endGO Cloud Management (`endgo/cloud-management`): operate cloud
 * services from a local endGO instance — provider seam (Cloudflare
 * first; GCP/AWS pending truths 32-33), policy-gated manager with
 * confirmations, practice gate, and a hash-chained audit ledger,
 * plus a clearly-labelled demo provider.
 *
 * Design: docs/cloud-management.design.md. Credentials come from the
 * environment, live only in a provider closure, and are sent only to
 * that provider's pinned API origin.
 */
export * from './core.js';
export * from './cloudflare.js';
export * from './demo.js';
export * from './targets.js';
