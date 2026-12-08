# Deployment handoff

This handoff describes the automatic Neverflat deployment that runs after a
push to main. Use the local service checks to verify the update and prepare
the protected target recovery settings before merging. [Rollout procedure](../DEPLOYMENT.md#first-rollout-with-award-recovery)

## Automation boundary

The single build-and-deploy job builds the existing Dockerfile and publishes
the source commit tag. It validates and uses the immutable image digest from
that build. It checks the SSH target, then copies `compose.production.yaml`
to a staging directory while the existing Compose file remains active.

Before SCP, /root/neverflat must resolve to the canonical Neverflat directory.
The existing .env must be inside that directory, the Compose destination must
not be a symlink or escaped path, neverflat-db must carry Compose labels
neverflat|postgres, and any existing neverflat-app must carry neverflat|app.
The check reads shared-proxy and verifies Compose without starting a service.

The deploy step validates the full source SHA and image digest, then rechecks
the canonical .env, Compose paths, database, app labels, and shared-proxy.
It writes a private mode-600 `pg_dump` for database `nvf_award` as role
`postgres` and verifies the dump with `pg_restore --list`. GitHub Container
Registry (GHCR) login uses a temporary `DOCKER_CONFIG` below `/root/neverflat`.
The workflow carries forward any existing root Docker CLI plugin directory and
removes its own temporary directory on exit.

The pinned candidate checks recovery configuration in a container with no
network access. The target `.env` supplies the recovery flag and keys. An
invalid or disabled configuration stops the rollout before the service is
replaced. Before replacement, the workflow validates and preserves an
existing immutable pin. Only when no valid pin exists does it resolve the
running app's exact repository digest and preserve it in `.env` for rollback,
including a first rollout from `:latest`. This keeps a still-running failed
candidate from replacing the known-good rollback reference on retry.
After app launch, the workflow verifies the running image and polls
`/ingest/health` with bounded timeouts. The required read-only API smoke runs
before a separate target-side step rechecks the candidate and atomically saves
its digest as `NEVERFLAT_IMAGE`. If smoke fails, the previous pin remains
available for an operator-led rollback. The workflow does
not create shared-proxy, use --remove-orphans, start PostgreSQL, recreate the
database, or print secrets or dump contents. The existing target secret
resolver remains scoped to the Neverflat process.

## Local evidence

The focused offline checks are:

~~~powershell
python scripts/test_production_deployment.py
python scripts/test_production_workflow.py
~~~

They exercise the helper and workflow behavior with disposable local fixtures
and fake Docker/PostgreSQL commands. They do not provide live target
acceptance, provider health, partner delivery, or financial-chain evidence.

## Data and runtime boundary

The Dockerfile entrypoint runs the checked-in migration chain before the API
listens, including active-wallet migration 022, the additive
`024_add_admin_alert_settings` migration, after transaction-reliability
migration 023, and the additive award recovery migration 026. The target backup
is taken before the new app is launched. Preserve the
existing eMAID, wallet, balance, award, spend, receipt, reservation, operation,
signer, chain, and token identities.

Alert recipient and channel settings are stored in `admin_alert_settings`.
`SENDGRID_API_KEY` and `ADMIN_ALERT_EMAIL_FROM` remain environment-only
deployment secrets; the admin API exposes provider configuration state without
returning either secret. A SendGrid HTTP 202 means provider acceptance and is
not inbox-delivery proof. Existing generic webhook delivery remains available
through the channel setting and `ADMIN_ALERT_WEBHOOK_URL`. A legacy webhook
remains the default when present; selecting `both` reports incomplete
configuration until both providers are available.

The RPC fallback documented in API.md is same-chain and bounded. Raw-send
failover may retry only identical already-signed bytes and retains the original
operation identity. It never re-signs, allocates a new nonce, or creates a
replacement.

## Open target facts

Before treating a run as accepted, the operator still records the target host,
proxy route, PostgreSQL backup and restore result, image/build revision, chain
identity, signer source, configured credentials, health/readiness response, and
any pending transaction or migration evidence. A local or CI success does not
verify those target-specific facts.
