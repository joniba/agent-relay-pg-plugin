# agent-relay-pg-plugin

> Cross-machine messaging for [agent-relay](https://github.com/joniba/agent-relay) — a drop-in
> plugin that swaps the local SQLite transport for a shared **Postgres** mesh, so Copilot CLI
> sessions on **different machines** can wake each other.

agent-relay core is **local-only** by default (sessions on one machine). Installing this plugin adds:

- a **Postgres transport** (shared DB; each machine mints its own short-lived **Microsoft Entra**
  token locally — tokens are never copied between machines),
- the **machine** concept core drops — the wake header and roster show which machine a peer is on.

## Install

For a new machine, run the guided installer in a terminal:

```bash
npx --yes github:joniba/agent-relay-pg-plugin#main install
```

Provide the database hostname, role, and database name, followed by the Azure sign-in email and
tenant ID. The database role can be different from the email you use to sign in (for example,
for a guest user). The installer repeats the account and tenant before starting Azure sign-in.
It prints a URL and one-time device code in the terminal; no Windows sign-in window is required.
On slow machines the code may take several minutes to appear. The command reports the current
step and elapsed time, including the separate Azure CLI token request after browser approval.
It checks the saved account and tests the database connection before saving relay settings.
Then it uses the core installer to install the plugin without replacing a custom status line.

**Requirements:** Node 22.5+ (guided Azure profiles require `node:sqlite`, available by
default from Node 22.13 on the 22.x line), Git, Azure CLI for Azure sign-in, and an existing reachable
PostgreSQL database. If you already use a database password, `install` reads it from the saved
configuration and does not open Azure sign-in. For environment-only automation use the manual path.

### Check or recover a connection

Run these directly in a terminal; no Copilot session is required:

```bash
npx --yes github:joniba/agent-relay-pg-plugin#main doctor
npx --yes github:joniba/agent-relay-pg-plugin#main repair
```

`doctor` never opens interactive sign-in or changes relay settings. It checks that the plugin
is installed, obtains a token if needed, and verifies PostgreSQL with `SELECT 1`.
If it reports a missing, expired, or unreadable login, run `repair`. It signs in to a fresh,
dedicated Azure CLI profile, checks the saved account and tenant, and switches profiles only
after PostgreSQL accepts the credentials. It does not delete the old profile or change your
ordinary Azure CLI sign-in. After a successful repair, reload Agent Relay in any affected
Copilot sessions, one at a time. Login errors never silently switch to the local SQLite relay.
An already-running session with a known invalid managed profile does not keep starting Azure CLI
processes while waiting for that reload. If your organization blocks device-code sign-in, contact
its administrator; setup does not bypass that policy or change your other profiles.

To run the installed `doctor` or `repair` without downloading the command again, run
`node "<COPILOT_HOME>/extensions/agent-relay/plugins/agent-relay-pg/scripts/agent-relay-pg.mjs" doctor`
or replace `doctor` with `repair`. Use the guided commands for the default plugin installation;
for a custom plugin directory or entry list, use the manual configuration path below.

### Manual configuration / automation

The optional manual path is to install with the core installer and supply the following
settings in `<COPILOT_HOME>/extensions/agent-relay/plugins/agent-relay-pg/.env` or the process
environment. For Azure, the guided installer is preferred: it records the expected login
and keeps it separate from other Azure CLI use.

Guided install and repair verify the database settings they will leave on disk. Unset conflicting
shell overrides before running them. `doctor` checks the effective configuration in its current shell.
When using `AGENT_RELAY_ENV_FILE`, give the guided commands a fully qualified path.
The relay expects normal PostgreSQL result decoding; a `PGBINARY` entry in the plugin's `.env`
is not supported.

```ini
AGENT_RELAY_PG_HOST="pg-agent-relay-<unique>.postgres.database.azure.com"
AGENT_RELAY_PG_USER="<your-entra-admin-upn>"
AGENT_RELAY_PG_DB="agentrelay"
# AGENT_RELAY_AZURE_TENANT="<tenant-id>"   # if your account spans tenants / the DB tenant needs MFA
```

The authorization provider uses the configured Azure CLI login only; it does not
fall back to PowerShell, managed identity, or environment credentials. On Windows, the
standard MSI Azure CLI Python program runs directly, without an intermediate command
shell, so a timed-out request cannot leave its Python program running.

Authorization has its own limit (180 seconds for legacy profiles, 300 seconds on Windows for
the guided setup) and normally runs before the 30-second database connection timer starts.
On Windows, guided setup and repair protect the saved encrypted cache: Azure CLI refreshes a
private working copy and Relay publishes that copy only after a successful authorization.
A killed process cannot truncate the saved cache. Azure CLI telemetry upload subprocesses are always disabled in the
authorization child environment (`AZURE_CORE_COLLECT_TELEMETRY=false`), and
connection lifetimes are jittered across 40–50 minutes so concurrent sessions do not
renew in lockstep. Concurrent requests in one session share a single authorization.
Each session reuses its own in-memory token until five minutes before the reported expiry.
Azure CLI manages its own sign-in cache. A failed sign-in or a timed-out CLI process is
not immediately retried at startup.

### Retrying a failed startup

On a Relay core with on-demand recovery, follow the retry hint after a temporary
network failure or a stopped authorization helper. Use `list_relay_agents` once.
This starts one connection attempt, not a repeating job. If a different session
owns authorization or a cooldown is active, the attempt defers instead of waiting
in the startup queue. An admitted helper still has its normal deadline. Recovery
keeps one database connection through migration and registration. It tries both
required locks without waiting and stops if either is busy. Each recovery query
has its own timeout (30 seconds by default), not a total startup deadline.
A query timeout discards the connection. Normal startup and later polls retain
their existing behavior. Wait for connection confirmation before using Relay again.
A rejected sign-in still needs
`repair`; retrying does not open an interactive login. Older cores require an
extension reload after a failed startup.

### Multiple sessions on one machine

Live participating extensions using the same managed Azure profile, account, tenant, scope
and Relay data directory allow **one authorization helper at a time**. A successful cold start still
requires one helper per session: no token is handed from one session to another. Start or
reload sessions one at a time on a slow machine. At startup a waiting request has up to one
authorization timeout to obtain the turn, separate from the CLI's own deadline. Queue contention counts
against the existing bounded startup attempts. After other sessions connect, use the
retry hint above, or reload on older cores. During renewal a busy lock defers the request
immediately: another poll can reuse a returning connection. If a tool request really
needs a new connection, retry it after the active authorization finishes.

After a failed acquisition the group pauses new launches for 30, 60, 120, 240, then at most
300 seconds. A successful acquisition clears the pause. Session-specific launch failures
(for example a missing executable) do not delay other sessions. The normal database retry
delay still caps at one minute. When authorization is deferred and there is a pooled
connection, the next poll is scheduled within 20 seconds to catch a returning healthy
connection before its 30-second idle timeout. If the pool was empty when a longer retry
was scheduled, a newly released idle connection brings that receive check forward.
This replaces the pending retry without shortening the launch pause.
Ordinary renewals need no user action. A confirmed account or sign-in failure produces one actionable warning
on renewal per affected session; run the installed repair command and reload affected sessions.
Previously running versions do not participate until reloaded.

Coordination uses Node's built-in `node:sqlite` (use Node 22.13+ or a runtime with that
module enabled). A local file under `authorization` in Relay's data directory records only
a failure count, retry time and an optional known error category, not tokens, account names
or server output. No background service, periodic refresh or sign-in is added. If the state
directory is inaccessible the plugin reports an error instead of starting uncoordinated
helpers. Password mode, unmanaged Azure profiles, and explicit setup/doctor checks do not
use this runtime coordination. Cancellation stops the owned helper before releasing the
lock. A forced host exit releases the lock but cannot guarantee Windows also stopped
the child process; it may briefly overlap a new launch. This is not a process supervisor.

The relay log records authorization starts, program process IDs, elapsed times, shared
requests, cache hits, connection timing, and polling recovery. It never records token
values, command output, or connection passwords. After updating an installed plugin,
reload only the selected sessions, one at a time, and verify an actual remote roster.

**Local / CI (password auth, no Azure)** — TLS off, password instead of Entra (throwaway DBs only):

```ini
AGENT_RELAY_PG_HOST="localhost"
AGENT_RELAY_PG_USER="postgres"
AGENT_RELAY_PG_DB="postgres"
AGENT_RELAY_PG_PASSWORD="postgres"
AGENT_RELAY_PG_SSL="false"
```

> **Gotcha:** double-quote any value containing `#` (e.g. an Entra guest UPN `user#EXT#@tenant`) —
> the `.env` parser treats an unquoted `#` as a comment.

### Provision a database (one-time, optional)

If you don't already have a Postgres, provision an Azure one **from a clone** (not part of the install):

```bash
git clone https://github.com/joniba/agent-relay-pg-plugin
cd agent-relay-pg-plugin
az login                                      # the signed-in identity becomes the DB admin
pwsh ./scripts/provision-azure.ps1 -ServerName pg-agent-relay-<unique>
```

It prints the `AGENT_RELAY_PG_HOST` / `_USER` / `_DB` values to put in the `.env` above.

### Verify + start

Run `doctor` on the installed plugin as described above.

Then start Copilot with extensions enabled:

```bash
copilot --experimental
```

On load you'll see `🌐 agent-relay: connected to remote transport as [<alias>]`, and peers on other
machines (also running this plugin against the same DB) become reachable via `send_message` /
`list_relay_agents`.

## How it works

This package is a normal agent-relay **plugin**: a default-export factory (`index.mjs`) returning a
Registration that declares a `transport` (Postgres; its `init()` owns the connect-retry), `credentials`
(Entra token provider, or env-password for local/CI), and an `interceptor` (re-adds the machine label to
the wake header + roster). The transport uses `pg`; default authorization uses Azure CLI
without importing the Azure identity SDK. **Core is not a dependency**; the installer git-clones it.

The installer copies a strict **runtime allowlist** into the plugin folder — `package.json`, `index.mjs`,
its connection and setup helpers, `transport/`, `credentials/`, and the installed `node_modules/`.
It does not ship tests or provisioning scripts. The set comes from this package's `files` list, which core reads when you run
`agent-relay --add-plugin`.

## Upgrading

Two different things get conflated here, so they're worth separating.

**Schema compatibility** is what can fail hard. **Feature availability** is what degrades quietly: an
older build is *relay-compatible but attribute-unaware* — it keeps messaging perfectly well, it just
doesn't know a newer column exists.

So the rule is **upgrade both machines before relying on attributes**, not because messaging breaks if
you don't, but because attribute visibility is asymmetric until you do.

### Two version numbers, not one

The database records both:

| Key | Meaning |
|---|---|
| `schema_version` | what shape the database is in |
| `min_reader_version` | the oldest build that can safely **read** that shape |

A build refuses only when `min_reader_version` exceeds what it supports — not merely because the
database is newer than it is. That distinction matters on a mesh: every migration so far has been
**additive**, a column older builds never select, so refusing on `schema_version` alone locked out
builds that would have worked fine. Upgrading one machine became a flag day for all of them,
protecting against nothing.

An additive migration therefore leaves `min_reader_version` alone, and older builds keep running. It
is raised only by a migration that genuinely breaks them — dropping or renaming a column they select,
changing a type underneath them, or altering what existing data means. Then the refusal is real, and
the error says which version is required.

> **This does not retroactively rescue migration 2.** A build older than this one has no notion of
> `min_reader_version` and refuses on `schema_version` alone, so the staggered-upgrade window still
> costs one flag day — the last one.

| Scenario | What happens |
|---|---|
| Older session already running when a migration commits | Keeps relaying. The check runs once inside `migrate()` at init and never rechecks — it simply never gains the new capability |
| Fresh start of a build that predates `min_reader_version`, against schema 2 | `migrate()` refuses; that session's relay is inactive. Upgrade it — this is the last migration that does this |
| Fresh start of an older build against a later **additive** migration | Runs normally. `min_reader_version` still permits it, and it does not migrate or rewrite the version |
| One machine upgraded, the other still running its old build | Messaging continues both ways; attributes are visible only to the upgraded side |
| Both upgraded, started at the same moment | An advisory transaction lock serialises them: one migrates, the other observes the result |
| Migration fails part-way | It is one transaction — it rolls back, init fails, and neither version is bumped |
| Downgrade, or removing the plugin | There is no down-migration. The column stays; the database does not revert |

Migration 2 is backward-compatible because the new column has a **default** (`jsonb NOT NULL DEFAULT
'{}'`) and older builds select explicit column lists — not because it is nullable. That is a property
of this migration, not a promise about every future one, which is precisely why the promise is now
recorded in the database rather than inferred.

> **Note:** `scripts/preflight-cross-machine.mjs` brings the transport up, which means it **runs the
> migration**. The apparently read-only check is what performs the upgrade — and since you run it from
> a clone, it can advance the shared database while the `npx`-installed plugin on *either* machine is
> still the older build. The next fresh start of that installed build will then refuse. If that
> happens, upgrade the install rather than the clone:
>
> ```bash
> npx --yes github:joniba/agent-relay --add-plugin github:joniba/agent-relay-pg-plugin
> ```

## Session attributes

Core lets a session publish key/value facts about itself onto its registry entry, and this transport
stores them in a `jsonb` column that every machine shares. This is a **plugin-facing** capability on
the relay handle — `relay.setAttributes` — not a new tool you can call from a Copilot session. What
consumes it is another plugin.

- **PATCH, not replace.** Keys you send are set, keys you omit are untouched, and a `null` value
  removes a key. The merge happens in Postgres (`||` and `- key`), so two sessions patching
  *different* keys concurrently don't clobber each other. Same-key writes are last-writer-wins.
- **Writing another session's row needs `force: true`.** A trusted-mesh convention that makes the
  dangerous call look dangerous — not an authorization boundary. Nothing stops you setting it.
- **`machine` is effectively reserved.** `listAgents` overlays the transport-derived machine name on
  top of whatever the session published, so a session cannot lie about which machine it is on — and
  cannot use that key for anything else.
- **They live exactly as long as the row does.** A graceful exit marks the session offline and *keeps*
  the row, so a resumed session still has its attributes. The sweep is the real bound: agent rows go
  after seven days (`AGENT_RELAY_PG_AGENT_TTL_DAYS`), and the attributes go with them.

## Security model

For the **Azure / Entra** path:

- **Microsoft Entra token + TLS is the entire boundary.** Password auth is disabled on the provisioned
  server; only a valid token for a server admin can connect.
- **No IP allowlist** — home/office egress IPs rotate, so network location isn't a control. Public
  network access stays on, gated by authentication.
- Tokens are acquired **locally per machine**, are not written to the plugin's config or logs, and are
  never transferred between machines.
- The four connection values (host, admin user, database name, tenant id) are **not secrets**.

(The local / CI **password** path — `AGENT_RELAY_PG_PASSWORD`, TLS off — is for a throwaway local Docker
or CI database only, not a shared production mesh.)

## Resilience

If the database can't be reached **at startup**, the transport handles it without a silent fallback to
the local mesh (that would split your machines onto separate stores without telling you):

- **Transient** failures (temporary network or database blips) are **retried a few times**;
  **deterministic** ones (missing sign-in / `az login` required, wrong tenant/account such as
  `AADSTS50020`, authorization timeout, or an unsupported newer schema) **fail fast**. Either way,
  if startup can't complete, the session runs **inactive**.
- For a transient failure follow the on-demand retry hint. For a sign-in or configuration
  failure, repair the cause and reload. Older cores need a reload after any startup failure.
- A transient **mid-session** blip is ridden out by the receive poll loop (it resumes on the next poll,
  no fallback). Retry a roster lookup after connectivity returns. If a send reports uncertain
  delivery, check with the recipient before resending; the insert may have committed.
  Explicit statement rejection detection uses the bundled JavaScript `pg` driver.
  With an optional native driver, unrecognized errors are conservatively reported
  as uncertain rather than treated as proof the message was not sent.
  PostgreSQL uses the same code (`57014`) for cancellation and statement timeout.
  For explicit startup recovery the plugin looks for the English phrase
  `statement timeout` (case-insensitive). This can miss translated messages or
  misinterpret nonstandard wording. A server rejection of a message insert with
  that code is definite regardless of wording. Ordinary startup's bounded retry
  policy is unchanged. Both core and plugin must support explicit recovery.

A session-owned, advisory-lock-guarded sweep prunes old messages (> 24 h) and long-gone peers (> 7 d), so
no always-on cleanup job is needed.

## Upgrade / uninstall

Upgrades can use the guided installer; removal uses the core installer:

- **Upgrade:** re-run the add command — it re-clones and reinstalls the plugin (your `.env` in the
  plugin folder is preserved across the upgrade):

  ```bash
  npx --yes github:joniba/agent-relay-pg-plugin#main install
  ```

- **Remove just this plugin** (core stays, reverts to the local SQLite default):

  ```bash
  npx --yes github:joniba/agent-relay --remove-plugin agent-relay-pg
  ```

- **Remove the whole extension** (core + every plugin):

  ```bash
  npx --yes github:joniba/agent-relay --uninstall            # add --purge to also delete the local runtime DB + logs (never Azure)
  ```

(None of these touch your Azure database — see *Teardown* below for that. Your plugin `.env` lives in the
plugin folder, so removing the plugin removes it too.)

## Teardown (remove the Azure resources)

To remove just the database server this plugin provisioned (safe even if the resource group holds other
resources):

```bash
az postgres flexible-server delete --resource-group rg-agent-relay --name pg-agent-relay-<unique> --yes
```

Only if `rg-agent-relay` is **dedicated** to this plugin, you can delete the whole group:

```bash
az group delete --name rg-agent-relay --yes        # deletes EVERYTHING in the group
```

(Use your actual `-ResourceGroup` / `-ServerName` if you customized them. To stop using cross-machine
messaging *without* deleting the database, just uninstall the plugin — see above.)

## Configuration

| Var | Meaning |
|---|---|
| `AGENT_RELAY_PG_HOST` / `_USER` / `_DB` | Postgres host, login user, database name (required). For the Azure path `_USER` is the Entra admin UPN the provision script prints; for password auth it's the Postgres role. |
| `AGENT_RELAY_PG_PORT` | Port (default `5432`). |
| `AGENT_RELAY_PG_SSL` | `false` to disable TLS (local Docker); TLS on by default (Azure). |
| `AGENT_RELAY_PG_PASSWORD` | Use password auth instead of Entra (local / CI). |
| `AGENT_RELAY_AZURE_TENANT` | Target tenant id for `az login` / token (multi-tenant or MFA). |
| `AGENT_RELAY_AZURE_ACCOUNT` | Expected Azure sign-in email, saved by guided setup or repair. It is not the PostgreSQL role. |
| `AGENT_RELAY_AZURE_MANAGED_PROFILE` | The profile path recorded by setup and repair. Leave this value unchanged when overriding `AZURE_CONFIG_DIR` for an ordinary Azure CLI profile. |
| `AZURE_CONFIG_DIR` | Isolate the `az` profile used for the token. |
| `AGENT_RELAY_HOST` | Override this session's machine label (default: hostname). |
| `AGENT_RELAY_ENV_FILE` | Path to a `.env` the plugin reads its settings from at runtime (overrides the default `<plugin-dir>/.env`). |
