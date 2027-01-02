# endGO container example

The container materialization of an endGO app: the same app shape as
the function targets, packaged as an OCI image whose entry is the
existing Bun adapter (`serveBun`) listening on `$PORT`, with a
`/health` endpoint. Design: `docs/deployment-targets.design.md`
(targets `aws-ecs-alb`, `gcp-cloud-run`, `azure-container-apps`).

**Unverified-live.** No Docker was available in the environment that
wrote this example, so the image has not been built, run, pushed, or
deployed from this repo. The entry server is verified directly under
Bun (`bun examples/container/server.ts`, then `curl
http://127.0.0.1:8080/health`). Image build + push + live deploy to
GCP Cloud Run (first named container target, a shipped-default
choice) is pending truth 35; the GCP/AWS/Azure provider adapters
that would drive the ceremony are truths 32/33/36. Every registry
command below is documented, not executed.

## Run the entry server (no Docker)

```sh
bun examples/container/server.ts
# -> listening on 0.0.0.0:8080; GET /health -> {"status":"ok"}
PORT=9090 bun examples/container/server.ts
```

## Build and run the image

Build context is the repo root (the entry imports `../../src`);
BuildKit reads `Dockerfile.dockerignore` beside the Dockerfile, kept
identical to `.dockerignore` in this folder:

```sh
docker build -f examples/container/Dockerfile -t endgo-container-example:2027-01-02 .
docker run --rm -p 8080:8080 endgo-container-example:2027-01-02
curl http://127.0.0.1:8080/health
```

The image is Bun-based (`oven/bun:1.4-alpine`, pinned to a minor
line as a shipped default — digest-pin before production), runs as
the non-root `bun` user, declares a `HEALTHCHECK` against `/health`,
and contains no secret value in any layer. Environment is injected
by the platform at run time; descriptors and docs carry names only:

```ts
import { validateContainerTarget } from 'endgo/cloud-management';

const { target, warnings } = validateContainerTarget({
  targetId: 'gcp-cloud-run',
  image: 'us-docker.pkg.dev/<project>/<repo>/endgo-container-example:2027-01-02',
  port: 8080,
  envNames: ['DATABASE_URL'], // names only; a NAME=value entry is refused
  healthPath: '/health',
});
```

There is no registry API client in endGO yet (pending truths
32/33/35/36); pushing is the operator's documented commands below.
Registry credentials come from each cloud CLI's own login flow —
never from the image, the descriptor, or this README.

## Push + deploy: GCP Artifact Registry → Cloud Run

```sh
gcloud auth configure-docker us-docker.pkg.dev
docker tag endgo-container-example:2027-01-02 \
  us-docker.pkg.dev/<project>/<repo>/endgo-container-example:2027-01-02
docker push us-docker.pkg.dev/<project>/<repo>/endgo-container-example:2027-01-02
gcloud run deploy endgo-container-example \
  --image us-docker.pkg.dev/<project>/<repo>/endgo-container-example:2027-01-02 \
  --port 8080 --region <region> \
  --set-secrets DATABASE_URL=<secret-name>:latest
# Secrets via Secret Manager references, never --set-env-vars with a
# secret value in CLI args (shell history / process list exposure).
```

Cloud Run injects `$PORT`; a new revision takes traffic per the
deploy's traffic settings (stage = revision with no traffic, promote
= traffic shift, big hook = shift back — the ceremony mapping truth
32 builds). Configure a startup probe against `/health`.

## Push + deploy: AWS ECR → ECS (ALB)

```sh
aws ecr get-login-password --region <region> \
  | docker login --username AWS --password-stdin \
      <account>.dkr.ecr.<region>.amazonaws.com
docker tag endgo-container-example:2027-01-02 \
  <account>.dkr.ecr.<region>.amazonaws.com/endgo-container-example:2027-01-02
docker push <account>.dkr.ecr.<region>.amazonaws.com/endgo-container-example:2027-01-02
# Then register a task definition revision naming that image and
# container port 8080, and update the ECS service behind the ALB
# target group (health check path /health):
aws ecs register-task-definition --cli-input-json file://task-definition.json
aws ecs update-service --cluster <cluster> --service <service> \
  --task-definition <family>:<revision>
```

The task definition (CPU/memory, log configuration, secret
references by ARN, ALB target group) is operator configuration this
example does not generate; truth 33 is the AWS provider adapter, and
whether Lambda or ECS is its first mapping is Matthew's open call.

## Push + deploy: Azure Container Registry → Container Apps

```sh
az acr login --name <registry>
docker tag endgo-container-example:2027-01-02 \
  <registry>.azurecr.io/endgo-container-example:2027-01-02
docker push <registry>.azurecr.io/endgo-container-example:2027-01-02
az containerapp create \
  --name endgo-container-example \
  --resource-group <resource-group> \
  --environment <container-apps-environment> \
  --image <registry>.azurecr.io/endgo-container-example:2027-01-02 \
  --target-port 8080 --ingress external \
  --env-vars DATABASE_URL=secretref:<secret-name>
```

Container Apps revisions carry the ceremony (new revision, traffic
weights, shift back); truth 36 is the Azure provider adapter.
Configure liveness/readiness probes against `/health`.

## Honest limits

- Image build/run/push/deploy unverified here (no Docker); entry
  server verified under Bun only. Pending truth 35.
- The image ships TypeScript source and Bun runs it directly
  (zero-dependency framework, no install step). Bundling, a distroless
  or compiled-binary image, and digest pinning are operator choices.
- Filesystem is ephemeral on every container target; durable state
  is an external service the app binds explicitly, and the
  deployment-target check refuses an intention that claims otherwise.
- Cold start is real on scale-from-zero targets (image pull + boot);
  the target descriptors state it rather than hiding it.
