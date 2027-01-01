// Scoped Workers conformance probe: real @cloudflare/workers-types
// bindings must be assignable to endGO's structural *Like interfaces.
import type {
  D1DatabaseLike,
  KVNamespaceLike,
  R2BucketLike,
  VectorizeIndexLike,
  WorkersAILike,
  QueueLike,
  WorkflowLike,
  DurableObjectNamespaceLike,
  CloudObjectStubLike,
  CloudflareQueuedJob,
} from '../src/adapters/cloudflare.js';
import type { WorkerLoaderLike } from '../src/sdep/cloudflare.js';
import type {
  CommerceD1DatabaseLike,
  CommerceKVNamespaceLike,
} from '../src/commerce/cloudflare.js';

type AssertAssignable<From, To> = From extends To ? true : never;

declare const d1: D1Database;
declare const kv: KVNamespace;
declare const r2: R2Bucket;
declare const vec: VectorizeIndex;
declare const ai: Ai;
declare const queue: Queue<CloudflareQueuedJob>;
declare const workflow: Workflow<CloudflareQueuedJob>;
interface CloudObjectRpc extends Rpc.DurableObjectBranded, CloudObjectStubLike {}
declare const objects: DurableObjectNamespace<CloudObjectRpc>;
declare const loader: WorkerLoader;

const d1Check: AssertAssignable<D1Database, D1DatabaseLike> = true;
const kvCheck: AssertAssignable<KVNamespace, KVNamespaceLike> = true;
const r2Check: AssertAssignable<R2Bucket, R2BucketLike> = true;
const vecCheck: AssertAssignable<VectorizeIndex, VectorizeIndexLike> = true;
const aiCheck: AssertAssignable<Ai, WorkersAILike> = true;
const queueCheck: AssertAssignable<Queue<CloudflareQueuedJob>, QueueLike<CloudflareQueuedJob>> = true;
const workflowCheck: AssertAssignable<Workflow<CloudflareQueuedJob>, WorkflowLike<CloudflareQueuedJob>> = true;
const commerceD1Check: AssertAssignable<D1Database, CommerceD1DatabaseLike> = true;
const commerceKvCheck: AssertAssignable<KVNamespace, CommerceKVNamespaceLike> = true;
const objectsCheck: AssertAssignable<DurableObjectNamespace<CloudObjectRpc>, DurableObjectNamespaceLike> = true;
const loaderCheck: AssertAssignable<WorkerLoader, WorkerLoaderLike> = true;

export const bindings = { d1, kv, r2, vec, ai, queue, workflow, objects, loader };
export { d1Check, kvCheck, r2Check, vecCheck, aiCheck, queueCheck, workflowCheck, objectsCheck, commerceD1Check, commerceKvCheck, loaderCheck };
