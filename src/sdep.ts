/**
 * SDEP — Service Deployment & Execution Protocol (endGO implementation).
 *
 * Implements SDEP v0.1 (`docs/SDEP RCF.md`, `docs/SDEP Spec.md`) as extended
 * by the Unified Event Model v0.2 (`docs/SDEP_Unified_Event_model_implemented_by_endGO.md`,
 * `docs/unified-sdep-event-plan.md`, `docs/SDEP extensions.md`):
 * a declarative control plane (`POST /v1/sdep`, `application/sdep`) over
 * immutable `@timestamp` service versions in STAGE/LIVE, a flow controller
 * (IMMEDIATE / ROLLED / DELAYED / weighted ROUTE splits / ROLLBACK), META
 * observability, lifecycle/heartbeat/alert subscriptions, and data-plane
 * dispatch to handlers bound per SOURCE under one of five signatures
 * (REQ_RES, REQ_CTX_RES, ACTOR_PAY_SRV, ACTOR_EVT_SRV, ACTOR_STREAM_BIDI).
 *
 * Canonical model (docs/sdep-canonical.design.md): the control plane is
 * itself built from endGO's composable parts — `defineSdepControlEndpoint`
 * returns a `defineEndpoint` module whose middleware
 * (`sdepErrorEnvelope`, `sdepParse`, `sdepAuth`, `sdepIdempotency`) are
 * real `endGOMiddleware` factories, and `createSdep` is the same pipeline
 * composed standalone. Policy is pure data (`SdepPolicy` /
 * `DEFAULT_SDEP_POLICY`); seams stay in options.
 *
 * This file is the facade: internals live in `src/sdep/`
 * (parser / policy / store / engine / control) and every historical
 * export is preserved. Zero runtime dependencies; Web Standard
 * Request/Response only. See `docs/sdep.implementation.md` for the
 * spec-to-code map and `docs/sdep.openAPI.json` for the wire contract.
 */
export { reply, emit, setSession, close } from './effects.js';

export {
  MUTATING_COMMANDS,
  SDEP_ERROR_HTTP_STATUS,
  InMemoryTelemetryStore,
  SdepError,
  parseDurationMs,
  parseSdepStatement,
  type DeployStatement,
  type DropStatement,
  type Effect,
  type EmitTarget,
  type FlowStrategy,
  type GuardClause,
  type GuardRule,
  type HealthClause,
  type MetaMetric,
  type MetaStatement,
  type PromoteStatement,
  type RollbackStatement,
  type RouteStatement,
  type SdepActor,
  type SdepAffinity,
  type SdepChannel,
  type SdepCommand,
  type SdepEnvironment,
  type SdepErrorCode,
  type SdepEvent,
  type SdepEventKind,
  type SdepEventSink,
  type SdepHandler,
  type SdepHandlerBinding,
  type SdepServerContext,
  type SdepSignature,
  type SdepStatement,
  type SdepSubscription,
  type SdepTelemetryStore,
  type SdepTransport,
  type SdepUnifiedEvent,
  type SplitKey,
  type StreamMessage,
  type SubscribeStatement,
  type TelemetrySample,
  type UnsubscribeStatement,
} from './sdep/parser.js';

export {
  DEFAULT_SDEP_POLICY,
  resolveSdepPolicy,
  type SdepPolicy,
  type SdepPolicyInput,
} from './sdep/policy.js';

export {
  InMemorySdepStore,
  type SdepHistoryEntry,
  type SdepIdempotencyRecord,
  type SdepStore,
} from './sdep/store.js';

export {
  SdepControlPlane,
  type SdepLiveGuardStatement,
  type SdepOptions,
  type SdepResult,
} from './sdep/engine.js';

export {
  createSdep,
  defineSdepControlEndpoint,
  mountSdep,
  sdepAuth,
  sdepErrorEnvelope,
  sdepIdempotency,
  sdepLocals,
  sdepParse,
  type SdepControlEndpoint,
  type SdepControlEndpointOptions,
  type SdepFetch,
  type SdepMountableApp,
  type SdepRequestLocals,
} from './sdep/control.js';
