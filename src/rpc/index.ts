/**
 * `endgo/rpc` — typed RPC over the Unified Event Model.
 * Explicit subpath export; never imported by the root `endgo` entry.
 */
export { createRpcClient, type RpcClientOptions } from './client.js';
export {
  createRpcHandler,
  registerRpcRoutes,
  httpRpcTransport,
  internalRpcTransport,
  mintRpcId,
  type RpcHandlerOptions,
} from './transport-http.js';
export { wsRpcTransport } from './transport-ws.js';
export {
  RpcError,
  type InferRpcManifest,
  type RpcCallOptions,
  type RpcClient,
  type RpcEnvelope,
  type RpcManifest,
  type RpcResponseEnvelope,
  type RpcRouteDefinition,
  type RpcTransport,
} from './types.js';
