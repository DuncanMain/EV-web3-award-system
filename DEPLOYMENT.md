# NVF Award Core deployment and operations

This runbook describes the checked-in Neverflat deployment flow and the
target facts that still belong to the operator. A push to main runs one
automatic build-and-deploy workflow. The workflow does not use a manual
release dispatch or a repository approval file.

## Deployment status

Use the GitHub Actions run to identify the source commit and image digest for a
release. Confirm the running image on the target when checking what went live.
Local verification uses disposable resources.

## Automatic main-push deployment

The production workflow is limited to a push on main and keeps a single serial
build-and-deploy job. It checks out the commit, builds the existing Dockerfile,
and publishes a source commit tag to GitHub Container Registry (GHCR).
Deployment uses the immutable image digest returned by that build. The Dockerfile
pins both its build and runtime stages to `node:24.22.1-alpine`, so local
container builds and production deployments use Node.js 24.22.1. The image
includes the backend and frontend built with that version. The Dockerfile
entrypoint remains:

~~~text
node dist/database/migrate.js && node dist/api.js
~~~

The image therefore applies the repository migration chain before the API
listens. The production Compose file keeps the existing database and app
definition; the app-only command below does not start or recreate PostgreSQL.

Before staging compose.production.yaml, the workflow makes an SSH target
check. /root/neverflat must resolve to the canonical directory, .env must
exist inside it, the existing neverflat-db labels must be neverflat|postgres,
and any existing neverflat-app must be labelled neverflat|app. The existing
Compose destination must be a regular path inside the canonical directory.
The check also verifies the Compose plugin and reads the existing shared-proxy
network; it never creates that network.

The deploy step validates the forwarded full source SHA and candidate digest.
It rechecks the canonical .env, Compose paths, database, app labels, and
shared-proxy. It then creates a
mode-600 private dump of nvf_award from neverflat-db using the postgres role,
and runs pg_restore --list against that dump before pulling or launching the
new app. GHCR login uses a temporary DOCKER_CONFIG directory below
/root/neverflat. Any existing /root/.docker/cli-plugins directory is made
discoverable through that temporary config; the owned temporary directory is
removed on exit and shared Docker credentials are left alone. The current
secret resolver remains in the automatic workflow and its values are passed
only to the target-side process. `ADMIN_ALERT_WEBHOOK_URL` is an optional
repository secret. When it is set, the deployment updates that target setting
without printing it; when it is blank, the existing target `.env` value is
preserved. The HTTPS email path uses the optional `SENDGRID_API_KEY` and
`ADMIN_ALERT_EMAIL_FROM` repository secrets, which are handled the same way:
blank values preserve an existing target value and non-blank values update it
without printing it. The sender must be verified with the email provider.
The deployment does not call the alert test endpoint, and a SendGrid HTTP 202
only proves provider acceptance rather than inbox delivery. Configure the
recipient and channel through the authenticated admin alert settings route
after deployment; provider credentials remain environment-only.

After the backup is verified, the workflow pulls the pinned candidate and
runs the recovery configuration check in a network-isolated container. Once
the check passes, it validates and preserves any existing immutable
`NEVERFLAT_IMAGE` pin before replacing the app. If no valid pin exists (the
first rollout from the legacy `:latest` setup), it resolves the exact
repository digest of the currently running `neverflat-app` and saves that
reference instead. The workflow logs the rollback digest before starting the
candidate. A retry preserves the known-good rollback image even if the failed
candidate is still running.

It then promotes the staged Compose file and starts only the `app` service.
It verifies the running container uses the candidate digest, then polls the
loopback `/ingest/health` endpoint with bounded timeouts. The required
read-only API smoke runs next. Only after that smoke succeeds does a separate
target-side step recheck the candidate image and container identity and
atomically save the candidate digest as `NEVERFLAT_IMAGE` in `.env` for later
restarts. A startup, health, or smoke failure leaves the previous pin
available. An operator handles any rollback because the candidate may already
have created financial activity.

The workflow does not use --remove-orphans, start or recreate the database,
mutate a different Compose project, or print the database dump or secret
values. The backup is retained below `/root/neverflat/backups` for the target
operator.

## Target facts and invariants

Record these values through the target owner without placing secrets in Git or
workflow logs:

- target host, proxy route, maintenance window, and secret owner;
- PostgreSQL server, database, role, volume, backup location, and restore owner;
- POLYGON_RPC_URL, optional same-chain fallback endpoints, CHAIN_ID, token
  contract, and treasury address;
- treasury signer source, API/admin credentials, identity header, and alert
  ownership; and
- the configured test identity for the service's read-only smoke checks.

Keep the existing eMAID-to-wallet derivation salt, treasury identity, token
contract, chain, signer, balances, awards, spends, receipts, reservations,
operation rows, and linked-wallet mappings. Do not relink wallets, reset the
database, delete history, or replay a financial operation because an app
deployment was retried.

The checked-in Compose file uses the existing .env, PostgreSQL database
nvf_award, role postgres, named volume pgdata, app container neverflat-app,
database container neverflat-db, and external network shared-proxy. The app
binds to 127.0.0.1:3005; PostgreSQL is not published. The existing target
environment and secret resolver remain the source of truth.

### First rollout with award recovery

Verify the service locally with a synthetic charge detail record (CDR), a
disposable database, and a local test chain. Check award recovery after restart,
one wallet credit, one signed discount receipt for the original reservation,
and the same result on replay.
Record the digest of the running production image before merging so the
previous release is identifiable if a rollback is needed.

Set `ENABLE_AWARD_TRANSACTION_RECOVERY=true` in the protected target `.env`.
Set `AWARD_RECOVERY_ENCRYPTION_KEYS` to a single-quoted JSON object mapping
key IDs to base64-encoded, randomly generated 32-byte keys.
Set `AWARD_RECOVERY_ACTIVE_KEY_ID` to an ID in that object. Keep the keys in
target-controlled secret storage and retain each previous key while any
unfinished recovery record still uses it. Keep the treasury signer stable
while its transactions are pending.

The candidate runs `node dist/checkAwardRecoveryConfig.js --require-enabled`
before starting the app. The check reads the target configuration and reports
only a status code. Missing keys, an invalid active key, or recovery being
off block the rollout while the current app continues running.

## Migration and backup boundary

The automatic image entrypoint runs migrations before the API starts. The
workflow takes the target-local pg_dump backup and verifies its readable
manifest before compose up; it does not run a second database creation or a
loopback migration runner. A target owner must still confirm that the existing
data is compatible with migrations 001 through 017, active-wallet migration
022, transaction-reliability migration 023, and additive admin-alert settings
migration `024_add_admin_alert_settings`
before accepting the new app. The alert migration seeds a placeholder or the
configured `ADMIN_ALERT_RECIPIENT`/`ADMIN_EMAIL`; set the owner recipient
through the authenticated admin settings route after deployment. Migration
023 covers durable prepared context, approval funding attempts, immutable
settlement context, the treasury lease table, and nonce uniqueness.
Migration `026_add_award_transaction_recovery` adds encrypted recovery fields
to the treasury lease table and preserves existing transaction records.
When an existing `ADMIN_ALERT_WEBHOOK_URL` is present and no explicit channel
is selected, migration 024 preserves the legacy `webhook` channel. Selecting
`both` requires both the webhook and email providers to be configured before
delivery is reported as complete.

For any target migration decision, quiesce writers through the target's normal
maintenance process, retain the verified backup, and restore-test a disposable
copy. Do not use compose down -v, DROP DATABASE, table cleanup, or
financial-row edits as deployment steps. The workflow backup is evidence of
the target state; it does not authorize a restore over the live database.

## RPC and application runtime

The runtime accepts the configured RPC primary and same-chain fallback
described in API.md. The default Polygon Amoy fallback is the verified
PublicNode endpoint; a custom primary requires an explicit same-chain backup.
Reads and preparation calls use bounded retries. A raw transaction may fail
over only with the exact already-signed bytes; the service never re-signs,
allocates a new nonce, or creates a replacement during provider failover.
Operation diagnostics retain the original identity and distinguish dependency
failure, ambiguous broadcast, and confirmation pending states.

Use the API and admin evidence endpoints for diagnosis. Do not use a real CDR,
spend, or reconciliation write as a generic deployment smoke test; those calls
can create reservations or financial side effects.

## Local verification

The focused offline checks are:

~~~powershell
python scripts/test_production_deployment.py
python scripts/test_production_workflow.py
~~~

The first suite covers the existing deployment helpers. The second executes
the workflow's extracted SSH scripts against fake Docker/PostgreSQL commands
and verifies wrong project/service, symlink, backup ordering, temporary Docker
config cleanup, health polling, and app-only Compose operations. These checks
do not contact a server, registry, provider, or production database.

The full application, frontend, package, and disposable PostgreSQL evidence is
kept under the dated diagnostic output used for the corresponding review. A
successful local check does not prove target credentials, target data
preservation, partner delivery, or live chain state.

## Rollback and incident handling

If the new app fails health, readiness, or the post-start smoke, retain the
image, logs, backup manifest, migration output, and RPC/transaction evidence.
The target `.env` should still contain the last verified immutable image
reference. Verify it against the operator's release record before using it.
Stop the app through the target's normal operator process and use a compatible
image only after checking schema and pending financial operations. Do not roll
back the database over chain activity, delete audit rows, rewrite wallet
mappings, submit a compensating transfer, or blindly replay an unknown
operation.

An older image may not understand active-wallet selection or transaction
reliability state. A rollback therefore requires a reviewed schema/data
compatibility decision and reconciliation of any saved transaction hash,
nonce, reservation, or settlement context before writers reopen.
To pause award recovery, use the normal operator process to set
`ENABLE_AWARD_TRANSACTION_RECOVERY=false` and restart the app. Keep the stored
keys and unresolved operations available for reconciliation and resumption.
