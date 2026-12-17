## Proposed execution bindings

Share & Compare supplies three cases for a future protocol revision.

> **Status (2026-12-17):** Parts of this proposal are now represented in
> the implemented SDEP v0.2 Unified Event Model; the rest remains
> proposed, with no formats or parameters decided.
>
> **Now represented:**
>
> * `META CAPABILITIES` carries `actor_policies`, `payload_encodings`,
>   and `host_interface_versions` (host-configurable lists; `endGO`
>   defaults `["verified-profile", "service", "public"]`,
>   `["application/json", "application/octet-stream"]`, and
>   `["sdep-host-v1"]`).
> * Every service `META` response exposes the **effective bindings** per
>   version: version, runtime, signature, shape, affinity, source,
>   environments, and whether a handler is bound.
> * The verified **actor stays outside caller-controlled payload**:
>   `ACTOR_PAY_SRV` and `ACTOR_EVT_SRV` receive the actor as a separate
>   argument, never as a payload field.
>
> **Still proposed** (no grammar, format, or parameter values decided):
>
> * The versioned **binding manifest** pinned by digest alongside
>   `SOURCE` — its grammar, digest format, route-conflict validation,
>   and promotion semantics.
> * **Invocation-level idempotency** policy — key scope, content-conflict
>   detection, and retention interval for deduplicated writes.
> * **Shared-state declarations** — logical storage dependencies,
>   consistency requirements, and rollback compatibility rules.
> * The finer actor-policy and payload-framing semantics below
>   (authorization revisions, pre-profile public calls, path/query/body
>   field separation, duplicate query keys, size limits) beyond the
>   advertised policy/encoding names.

### Independent actions on a shared HTTP path

Use a stable SDEP service path per action. The service path `/shareCompare/exportMe` can bind to `GET /v1/share-compare/me`, and `/shareCompare/eraseMe` can bind to `DELETE /v1/share-compare/me`. Each action keeps its own revision history, routing weights and rollback target. HTTP path templates carry parameter definitions for resources such as `/share-sets/{shareSetId}`.

Consider an optional versioned binding manifest pinned by digest alongside SOURCE. Describe the method, route template, entry point, payload shape, actor policy and host capability requirements. Validate route conflicts and missing capabilities before activation. Promote the same descriptor with the artifact and resolve logical bindings in the destination environment. Expose effective bindings and digests through META.

### Requestor verification and payload framing

Extend META CAPABILITIES with supported actor policies, payload encodings and host interface versions. ACTOR_PAY_SRV needs distinctions between verified profile access, service authorization and explicitly public calls. A profile creation action must be callable before a profile exists. A destructive action can require a current authorization revision.

A JSON shape should specify separate path parameters, query and body fields, including duplicate query keys and size limits. Keep the verified requestor outside caller-controlled data. Apply the same actor policy in direct invocation, internal RPC, canaries and fallbacks. Exclude credential material and raw payloads from telemetry.

### Shared state and invocation replay

Declare logical storage dependencies, environment isolation, interface revision and consistency requirements. Credential rotation and revocation require conditional updates and consistent reads across separately deployed actions. Validate shared-state compatibility before rollback. Preserve revocations and erasures when rolling code back.

The control-plane Idempotency-Key covers SDEP commands. Add separate invocation policy for safe reads, deduplicated writes and single attempts. After a timeout with an uncertain outcome, credential creation and rotation cannot automatically replay. A deduplicated submission needs a key scope, content conflict detection and a retention interval. Provider conformance tests should exercise timeouts that occur after commit.
