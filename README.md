<p align="center">
  <img src="client/public/favicon.svg" width="80" alt="DbBackup Logo" />
</p>

<h1 align="center">DbBackup</h1>

<p align="center">
  <strong>The agent-ready, self-hosted database backup platform.</strong><br/>
  Back up, restore and migrate MySQL, MariaDB and PostgreSQL (plus MongoDB and Redis backups) — over SSH tunnels, encrypted at rest,<br/>
  monitored around the clock — and drive it all from your AI agent via built-in MCP.<br/>
  Watched over by <strong>Disky</strong>, the mascot whose mood follows your backups.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/MCP-Agent--ready-6E56CF?logo=data:image/svg%2bxml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=" />
  <img src="https://img.shields.io/badge/Passkeys-WebAuthn-3178C6" />
  <img src="https://img.shields.io/badge/Encryption-AES--256--GCM-2DD4BF" />
  <a href="https://hub.xerj.org/contributors/hamzasgd"><img src="https://hub.xerj.org/contributors/hamzasgd/badge.svg" alt="XERJ Corpus Hub contributor" /></a>
  <a href="https://glama.ai/mcp/servers/hamzasgd/DbBackup"><img src="https://glama.ai/mcp/servers/hamzasgd/DbBackup/badges/score.svg" alt="hamzasgd/DbBackup MCP server" /></a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=white" />
  <img src="https://img.shields.io/badge/Express-4-000000?logo=express&logoColor=white" />
  <img src="https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white" />
  <img src="https://img.shields.io/badge/PostgreSQL-16-4169E1?logo=postgresql&logoColor=white" />
  <img src="https://img.shields.io/badge/Prisma-5-2D3748?logo=prisma&logoColor=white" />
  <img src="https://img.shields.io/badge/Redis-7-DC382D?logo=redis&logoColor=white" />
  <img src="https://img.shields.io/badge/Tailwind_CSS-4-06B6D4?logo=tailwindcss&logoColor=white" />
  <img src="https://img.shields.io/badge/Vite-8-646CFF?logo=vite&logoColor=white" />
</p>

<p align="center">
  <img src="docs/screenshots/dashboard-playful.png" width="900" alt="DbBackup overview in the Playful theme: Disky the mascot, and a jar per database that empties as its last backup ages" />
</p>

---

## ✨ Features

### 🤖 AI Agents (MCP) — built in

- **Model Context Protocol server** at `/mcp` (Streamable HTTP, JSON-RPC 2.0) — connect Claude Desktop, Claude Code, Cursor, Windsurf, VS Code, Cline, Zed, Goose, ZCode, Kiro, Codex CLI, Gemini CLI or Trae
- **Scoped API keys** (`dbbk_mcp_…`, SHA-256-hashed at rest, shown once, instant revocation, optional expiry): **read ⊂ write ⊂ admin**, enforced per tool
- **Agent tools**: list connections, test connectivity, list/get backups, trigger backups, verify, heartbeat status, monitor status, storage usage, activity log, delete (admin) — restore deliberately not exposed
- **AI access to a database** (MySQL/MariaDB) — Turn on AI access for a single [database access](#database-access-gateway) and an agent can query that database at `/mcp/db` with three tools: `list_tables`, `describe_table` and `run_query`. It runs as that access's own database user, so the rights, end date, connection limit and query log you set for the access apply to the AI as well. Answers are capped (500 rows by default, 30 s per query, one statement at a time)
- **Hide or star sensitive columns for AI** — Per column, an AI session gets the value **starred** (`ham***@c***.com`, still usable in a filter) or the column is **hidden** (a statement that names it is refused before it reaches the database). Optionally, anything in an answer that looks like an e-mail address or a token is starred too
- **Backups started by a key without the admin scope** count toward "keep last N" only among themselves: such a key cannot push your own backups out of the window. Calls you approve, and admin keys, rotate with your backups as before
- **Listed where agents look for servers**: in the official [MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.hamzasgd/dbbackup) as `io.github.hamzasgd/dbbackup`, and on [Glama](https://glama.ai/mcp/servers/hamzasgd/DbBackup), where you can browse the server's tools and its quality score
- **For clients that only speak stdio**, a small bridge program does the same over stdin and stdout: see [MCP over stdio](#mcp-over-stdio)
- **Every call audited** (key, tool, outcome, duration, IP) with live usage tracking; ready-made per-agent config snippets with copy buttons in Settings → AI/MCP
- Rate-limited endpoint (120 req/min)

#### MCP over stdio

Most clients connect to `/mcp` by URL. For a client that can only start a program and talk to it over
stdin and stdout, DbBackup ships a bridge: it answers the handshake itself and sends every tool call to
your running DbBackup with your API key. The key's scope, the approvals and the audit log apply exactly
as they do over HTTP, and the bridge reads no database.

It takes two settings:

| Variable | Value |
|---|---|
| `DBBACKUP_MCP_URL` | The MCP endpoint of your DbBackup, such as `https://backups.example.com/mcp` |
| `DBBACKUP_MCP_KEY` | An MCP API key from **Settings → AI/MCP** |

With the Docker image (version 1.1.0 and later):

```json
{
  "mcpServers": {
    "dbbackup": {
      "command": "docker",
      "args": ["run", "-i", "--rm", "-e", "DBBACKUP_MCP_URL", "-e", "DBBACKUP_MCP_KEY",
               "ghcr.io/hamzasgd/dbbackup", "node", "server/dist/mcp-stdio.js"],
      "env": {
        "DBBACKUP_MCP_URL": "https://backups.example.com/mcp",
        "DBBACKUP_MCP_KEY": "dbbk_mcp_..."
      }
    }
  }
}
```

or from a built checkout, with `"command": "node"` and `"args": ["/path/to/DbBackup/server/dist/mcp-stdio.js"]`.

- From inside the container, a DbBackup on the same machine is `http://host.docker.internal:3001/mcp`, not `localhost`.
- Over plain `http://` to anything but this machine, the key crosses the network unencrypted. The bridge says so
  when it starts. It never follows a redirect, so the key is not sent anywhere but the URL you set.
- The tool list comes from your DbBackup, so it shows what your key may call. Without the two settings, or when
  your DbBackup cannot be reached, the bridge still lists the tools it knows, so a client or a directory can show
  what the server offers; a tool call then says that it reached no DbBackup.

### Core

- **Multi-Engine Support** — MySQL, MariaDB, and PostgreSQL via native CLI tools (`mysqldump`, `mariadb-dump`, `pg_dump`, `pg_restore`)
- **MongoDB & Redis** — MongoDB backup and restore (`mongodump` / `mongorestore`); Redis RDB snapshot backups (`redis-cli --rdb`). Redis restore is manual (it needs a server restart), and migration, sync and export cover the SQL engines only
- **Backup & Restore** — Multiple output formats: compressed SQL, plain SQL, custom (`.dump`), directory, and tar
- **Write protection** — Mark a connection as write-protected (like termination protection on a cloud database): DbBackup then refuses every write into it — restores, Compare & Sync, migrations, sync — and the connection can't be deleted, checked on the server and again by the background jobs right before they write. Backups, Compare and using it as a source keep working; restore drills use a separate temporary database
- **Compare & Sync** (MySQL/MariaDB) — Bring a copy up to date by copying only what changed, from any provider to any provider: it only needs to read the source and write the target. Each table is split into chunks along its primary key and both servers checksum their own chunks (128-bit, so only checksums cross the network); in a chunk that differs, rows missing on the target are added, changed rows replaced and rows only on the target deleted. The source is read in one consistent snapshot. **Compare** is read-only and reports per table; **Sync** needs the target database name typed back, never runs with source and target being the same database, creates tables missing on the target, leaves tables that exist only on the target alone, and skips (and reports) tables whose columns differ or that have no primary key. Every run still reads all rows on both sides; it saves network and writes, not reading
- **Run on the SSH server** (MySQL/MariaDB, opt-in per backup, restore and schedule) — Instead of running `mysqldump`/`mysql` on the DbBackup server through the SSH tunnel, run them on the connection's SSH server, next to the database: only the gzip-compressed data crosses the internet, and every query round trip stays local to that server. Much faster for distant databases (e.g. RDS behind a jump host). Needs the MySQL client and `gzip` on the SSH server and an SSH login allowed to run commands (a key limited with `restrict,port-forwarding` can only use the default). The password goes to a private option file in a `mktemp -d` directory (never a command line) that is removed when the command ends
- **Safe restores** — A Restores panel shows every restore with its step (download, decrypt, restore), how much of the backup has been read, speed and time left, and how it ended (with the error). Restoring into the database a backup was taken from (the same connection, or another connection to the same host and database) needs the database name typed back; a second restore into a database that is already being restored is refused; a restore cut off by an app restart is marked failed instead of silently re-run
- **PostgreSQL restores run backup code as its owner, all or nothing** — Every format is restored as one transaction: any error (a missing role, a truncated file, a plain backup restored over existing tables) leaves the database as it was. Code stored in the backup that runs during a restore (CHECK constraints, domains and generated columns while rows are loaded; a CHECK constraint added after the data) runs as the role that owns the table, inside a `SECURITY DEFINER` function where it cannot switch back to the restore login, so an ordinary role in the source database cannot use a restore to act as a superuser. psql commands in a backup (`\!`, `\o`, `\connect`, ...) are refused. The roles that own the backup's objects must exist on the target server (create them first), and the restore login must be a superuser or a member of them (without superuser rights, those roles also need CREATE on their schemas before the restore). Restores read archive formats through `pg_restore -f -` (a directory backup restores without parallel jobs)
- **Scheduled Backups** — Cron-based automation (hourly, daily, weekly, monthly, or custom cron expressions)
- **Cross-Engine Migration** — Migrate data between databases of different types (e.g., MySQL → PostgreSQL). A PostgreSQL → PostgreSQL migration runs in one transaction, so a failed migration leaves the target as it was, and adds triggers only after the rows are in, so source triggers never run on the copied rows. Like a restore, the copied objects keep their source owners and privileges, and code written by a source role (CHECK constraints, domains, generated columns, index expressions, materialized views) runs as that role, never as the target login: those roles must exist on the target, and the target login must be a superuser or a member of them. For a source you trust, *Give copied objects to the target login* makes the target login own everything instead: no roles are needed, but the source's code then runs with the target login's rights (copied `SECURITY DEFINER` functions are then not executable by `PUBLIC`; grant `EXECUTE` to the roles that need them). psql commands in pg_dump's output are refused; the SQL itself comes from the source server, which the target has to trust
- **Data Export** — Export individual tables as JSON, CSV, or SQL
- **Retention Policies** — Age + "keep last N" rules per schedule, daily global sweep, and an on-demand **Purge Now** button
- **Safe Connection Deletion** — Delete a connection while keeping its backup history & files (or clean everything)

### Storage & Encryption

- **Local Disk** — Backups stored with owner-only (`0700`) permissions; never served publicly
- **Amazon S3 / S3-compatible** — AWS S3, DigitalOcean Spaces, MinIO, Backblaze B2, with a **bucket-privacy probe** on Test Connection (warns if the bucket is publicly accessible)
- **Google Drive** — OAuth refresh-token uploads into a `DbBackups` folder, quota-aware
- **🔐 Encrypted Backups at Rest** — Optional AES-256-GCM encryption (`.enc`) with a user passphrase. Plaintext is hashed, encrypted, **decrypted back and hash-verified before the plaintext is deleted** — a corrupt encrypted copy can never replace good data. Downloads/restores/verification decrypt transparently; passphrase rotation keeps old backups readable (history + current-passphrase confirmation)

### Monitoring & Alerts

- **DB Heartbeat** — Per-connection `SELECT 1` health checks every 5 minutes (SSH-tunnel aware) with uptime %, latency, 7-day history, and **down/recovery alerts**
- **Monitors** — On each heartbeat, DbBackup reads a set of numbers from every connection, rates each one OK / warning / critical against thresholds you can change, keeps 30 days of history with a chart, and alerts you when a level changes (with a reminder every 24 hours while critical):
  - **Load**: connections in use (and who holds them), long-running queries, response time, open files
  - **Database health**: lock waits, deadlocks, slow queries, reads from disk, replication lag, database growth with a "full in N days" estimate
  - **PostgreSQL**: idle in transaction, transaction ID age (wraparound), dead rows. **MongoDB**: connections and WiredTiger cache. **Redis**: memory against `maxmemory`
  - **Backups**: a backup much smaller or larger than the last one, or one that took much longer than usual
  - **Access and security**: failed logins at the gateway, refused statements, AI (MCP) calls that fail, accesses at their connection limit or about to expire
  - A **Monitors** page leads with a verdict and lists problems worst first; a missing privilege shows as "unknown" with what to grant

  ![The Monitors page: a verdict, then the checks that need a look, worst first](docs/screenshots/monitors.png)

- **Alerts bubble** — Unread problems, warnings and notable news in one corner of every page
- **Storage Threshold Alerts** — Email/Slack when local disk, Google Drive quota, or your S3 budget crosses a threshold (default 80%); live usage bars on the Storage page
- **Login Alerts** — Email/Slack on every sign-in and wrong-password attempt (device + IP)
- **Activity Logs** — Complete audit trail of every action: logins, connections, backups, restores, storage changes, passkeys, sessions — with IP and device, shown as a timeline in plain sentences with category and problem filters
- **Real-Time Progress** — SSE for live backup/restore/migration progress
- **Backup Verification** — SHA-256 integrity checks with one-click verify

### Security & Access

- **Passkey (WebAuthn) Login** — Passwordless sign-in with Touch ID / Face ID / Windows Hello / security keys
- **Login Lockout** — 3 failed password attempts from one IP blocks that address for 15 minutes (tunable) with an email/Slack alert; a **cross-IP brute-force detector** catches VPN/proxy hopping (consolidated alert instead of a grief-able account lock) and per-attempt failure emails are throttled
- **Active Session Management** — See every logged-in device (browser, OS, IP, login time) and revoke individually or all at once
- **Password Change Lockdown** — Optional 2-hour sign-in cool-down after a password change (bank-style anti-takeover)
- **Credential Encryption** — All stored credentials and SSH keys encrypted with AES-256-GCM; versioned keys with rotation support
- **KMS Kill Switch** — Optional AWS KMS-wrapped master key: the encryption key **never touches the server disk**; revoking IAM/KMS makes stolen ciphertext permanently undecryptable
- **SSH Keys Out of the DB** — Reference a server-side key file instead of storing the PEM in the database
- **SSH Tunnels** — Connect to private databases through bastion hosts
- **Database access gateway** — Give developers their own MySQL/MariaDB login with only the rights you choose (read only, read and write, or picked rights; whole database or some tables; an end date). They connect DBeaver, DbGate or `mysql` to DbBackup over TLS — no SSH and no database password for them — and every query is logged. Turn it off or remove it in one click (see [Database access gateway](#database-access-gateway))
- **JWT + refresh rotation**, **rate limiting**, **secret redaction in logs**, **Helmet/CORS**, **SSL/TLS enforcement**, **secure memory handling**

### Integrations

- **Email Notifications** — SMTP alerts on success, failure, retention, heartbeat, storage, and login events
- **Slack Notifications** — Webhook alerts for all of the above

### UI/UX

- **Three themes** — Pick one under Settings → Appearance (remembered per browser); every page, dialog and the sign-in screens follow it:
  - **Playful** (default): clay surfaces, a floating navigation island, and a jar per database that empties as its last backup ages and fills while a backup runs
  - **Dark premium**: glass tiles, a top bar with a bottom dock, a Cmd/Ctrl+K palette for pages and connections, a coverage ring and a live countdown
  - **Rangeen**: coloured folder tabs, heavy outlines with hard shadows, a ticker and a ticket per database
- **Disky, the mascot** (Playful) — Its mood follows your backups: alarmed when a database is unreachable, dizzy after a failed backup, working while one runs, cheering when one lands, asleep at night. Dress it up with colours, hats and glasses; optional sounds are off until you switch them on
- **Failure-free streak** — How long since a backup last failed, and how many have completed in a row

| Dark premium | Rangeen |
|---|---|
| ![DbBackup overview in the Dark premium theme](docs/screenshots/dashboard-dark-premium.png) | ![DbBackup overview in the Rangeen theme](docs/screenshots/dashboard-rangeen.png) |

- **Responsive Dashboard** — Mobile-friendly layout with collapsible sidebar
- **Loading Skeletons** — Smooth loading states across all pages
- **Confirmation Dialogs** — Styled confirmation prompts for destructive actions

---

## 🛠️ Tech Stack

| Layer | Technology |
|---|---|
| **Frontend** | React 19, Vite 8, TypeScript, Tailwind CSS v4, React Router v7, Zustand, TanStack Query, React Hook Form, Zod, Lucide Icons |
| **Backend** | Node.js, Express.js 4, TypeScript, tsx (dev) |
| **Database** | PostgreSQL 16 via Prisma ORM 5 |
| **Queue** | BullMQ 6 + Redis 7 (via ioredis 6) |
| **Auth** | JWT (access + refresh tokens), bcryptjs, WebAuthn passkeys (@simplewebauthn) |
| **Encryption** | AES-256-GCM (Node.js `crypto`), Key Manager with rotation support, Cloud KMS providers (AWS, Azure, GCP, Vault) |
| **SSH** | ssh2 library |
| **Storage** | Local filesystem + AWS S3 SDK v3 + Google Drive (REST) |
| **Notifications** | Nodemailer (SMTP) + Slack webhooks |
| **Logging** | Winston + Morgan |

---

## 📁 Project Structure

```
DbBackup/
├── package.json                # npm workspaces root
├── docker-compose.yml          # The full app: DbBackup + PostgreSQL 16 + Redis 7
├── docker-compose.dev.yml      # PostgreSQL + Redis only, for running from source
│
├── client/                     # React + Vite frontend
│   ├── src/
│   │   ├── components/
│   │   │   ├── layout/         # Sidebar, DashboardLayout, ProtectedRoute
│   │   │   └── ui/             # Button, Card, Modal, Badge, Input, Select, Skeleton, ConfirmDialog, Toaster
│   │   ├── pages/
│   │   │   ├── auth/           # Login, Register
│   │   │   ├── dashboard/      # Dashboard overview
│   │   │   ├── connections/    # Manage database connections
│   │   │   ├── backups/        # Backup list, trigger, verify, download
│   │   │   ├── schedules/      # Scheduled backup management
│   │   │   ├── migrations/     # Cross-engine migration (modular components)
│   │   │   └── settings/       # Notifications, Storage, Retention, Audit
│   │   ├── services/           # API service layer (axios)
│   │   ├── hooks/              # useProgressSSE (SSE hook)
│   │   ├── store/              # Zustand stores (auth, toast)
│   │   └── lib/                # Axios client (with refresh queue), cn(), formatBytes, etc.
│   └── public/                 # Static assets (favicon, icons)
│
└── server/                     # Express.js backend
    ├── prisma/
    │   └── schema.prisma       # User, Connection, Backup, Schedule, Migration, AuditLog, CredentialAccessLog
    └── src/
        ├── controllers/        # Auth, Backup, Connection, Export, Migration, Notification, Restore, Schedule, SSE, Storage
        ├── services/
        │   ├── engines/        # MySQL, MariaDB, PostgreSQL, MongoDB, Redis engine adapters + ConnectionFactory
        │   ├── crypto/         # Key rotation, CryptoProvider interface, KMS providers (AWS, Azure, GCP, Vault)
        │   ├── migrations/     # Cross-engine migration: executors, schema builder, type mapper
        │   ├── security/      # Credential audit, rate limiting, secure credentials, connection validator
        │   ├── sync/           # CDC trackers, conflict resolver, sync types
        │   ├── crypto.service.ts
        │   ├── ssh.service.ts
        │   ├── token.service.ts
        │   ├── notification.service.ts
        │   ├── storage.service.ts
        │   ├── retention.service.ts
        │   ├── sse.service.ts
        │   ├── export.service.ts
        │   └── verification.service.ts
        ├── routes/             # Express route definitions
        ├── middleware/         # Auth guard, error handler, rate limiters, 404
        ├── queue/              # BullMQ queues & workers
        │   ├── backup.queue.ts
        │   ├── migration.queue.ts
        │   ├── schedule.queue.ts
        │   └── sync/          # Modular sync queue (handlers, validation, sanitation, execution, utils)
        └── config/             # Prisma client, Redis, Winston logger
```

---

## 🐳 Quick start with Docker

The whole app (DbBackup with its own PostgreSQL and Redis) runs from one compose file. The image
includes the database tools it needs (`mysqldump`, `pg_dump`, `mongodump`, `redis-cli`).

```bash
git clone https://github.com/hamzasgd/DbBackup.git
cd DbBackup
```

Create a `.env` with secrets generated for this install:

```bash
cat > .env <<EOF
JWT_ACCESS_SECRET=$(openssl rand -hex 32)
JWT_REFRESH_SECRET=$(openssl rand -hex 32)
ENCRYPTION_KEY=$(openssl rand -hex 32)
REDIS_PASSWORD=$(openssl rand -hex 32)
DB_PASSWORD=$(openssl rand -hex 32)
EOF
```

Start it with the published image:

```bash
docker compose pull
docker compose up -d --no-build
```

or build the image from the checkout instead:

```bash
docker compose up -d --build
```

Open <http://localhost:3001> and register your first account.

- The image is `ghcr.io/hamzasgd/dbbackup`, for `amd64` and `arm64`. `latest` is the newest release;
  set `DBBACKUP_VERSION=1.1.0` in `.env` to stay on one version.
- **Keep `.env` safe and backed up off this server.** `ENCRYPTION_KEY` protects every stored
  database password, SSH key and storage credential: without it they cannot be read again.
- Behind a reverse proxy or on another address, set `CLIENT_URL` (and `TRUST_PROXY`) in `.env`.
  Read [Security & Data Safety](#-security--data-safety--read-this-before-production) before
  putting it on the internet.

---

## 📋 Prerequisites

These are for running DbBackup **from source**, for development. With Docker (above) you need none of them.

- **Node.js** ≥ 20 (22 LTS recommended; the Docker image uses Node 22)
- **Docker** & **Docker Compose** (for PostgreSQL and Redis)
- **Database CLI tools** installed on the host:
  - MySQL / MariaDB: `mysqldump`, `mysql`, `mariadb-dump`, `mariadb`
  - PostgreSQL: `pg_dump`, `pg_restore`, `psql`
  - MongoDB (optional): `mongodump`, `mongorestore` (MongoDB Database Tools 100.x)
  - Redis (optional): `redis-cli`
  - Cross-Engine Migrations: `pgloader` (required for MySQL to PostgreSQL migrations)

---

## 🚀 Getting Started

### 1. Clone the repository

```bash
git clone https://github.com/hamzasgd/DbBackup.git
cd DbBackup
```

### 2. Start infrastructure

```bash
docker compose -f docker-compose.dev.yml up -d
```

This starts **PostgreSQL** on port `5433` and **Redis** on port `6379`, both reachable from this machine only.

> **Note:** Port `5433` is used to avoid conflicts with a local PostgreSQL on `5432`. Change it in `docker-compose.dev.yml` if needed.

### 3. Install dependencies

```bash
npm run install:all
```

### 4. Configure environment

```bash
cp server/.env.example server/.env
```

Edit `server/.env` with your values:

```env
DATABASE_URL="postgresql://dbbackup:dbbackup_secret@localhost:5433/dbbackup?schema=public"
JWT_ACCESS_SECRET=<random-string>
JWT_REFRESH_SECRET=<different-random-string>
ENCRYPTION_KEY_PRIMARY=<64-hex-char-string>
```

> **Generate secrets:**
> ```bash
> openssl rand -hex 32
> ```
>
> Generate each one for this install. The encryption key protects every stored database password, SSH key and storage credential: in production the app refuses to start with a key copied from an example file, or with the example JWT secrets. If you already run with one, see [Rotating the encryption key](#rotating-the-encryption-key).

### 5. Run database migrations

```bash
cd server
npx prisma migrate dev
npx prisma generate
cd ..
```

### 6. Start the application

```bash
npm run dev
```

This starts both the API server and the React frontend concurrently.

| Service | URL |
|---|---|
| **Frontend** | http://localhost:5173 |
| **API** | http://localhost:3001/api |
| **Prisma Studio** | `cd server && npx prisma studio` |

### 7. Create your account

Open http://localhost:5173 and register your first user.

---

## 🗄️ Supported Backup Formats

| Engine | Format | Extension | CLI Tool |
|---|---|---|---|
| MySQL / MariaDB | Compressed SQL | `.sql.gz` | `mysqldump` / `mariadb-dump` |
| MySQL / MariaDB | Plain SQL | `.sql` | `mysqldump` / `mariadb-dump` |
| PostgreSQL | Compressed SQL | `.sql.gz` | `pg_dump` + gzip |
| PostgreSQL | Plain SQL | `.sql` | `pg_dump` |
| PostgreSQL | Custom | `.dump` | `pg_dump -Fc` |
| PostgreSQL | Tar | `.tar` | `pg_dump -Ft` |
| PostgreSQL | Directory | folder | `pg_dump -Fd` (parallel) |
| MongoDB | Gzipped archive | `.archive.gz` | `mongodump --archive --gzip` |
| Redis | RDB snapshot | `.rdb` | `redis-cli --rdb` |

---

## ⚙️ Environment Variables

Key variables (full annotated list in [`server/.env.example`](server/.env.example)):

| Variable | Description | Default |
|---|---|---|
| `PORT` | API server port | `3001` |
| `DATABASE_URL` | PostgreSQL connection string | — |
| `JWT_ACCESS_SECRET` / `JWT_REFRESH_SECRET` | Token signing secrets | — |
| `ENCRYPTION_KEY` | Legacy encryption key (still decrypts existing rows) | — |
| `ENCRYPTION_KEY_PRIMARY` + `ENCRYPTION_KEY_V1...` | Versioned keys for rotation | — |
| `KMS_WRAPPED_MASTER_KEY` | **Kill-switch mode**: master key wrapped by AWS KMS, unwrapped in memory at boot — never on disk | — |
| `AWS_KMS_KEY_ID` / `AWS_REGION` | KMS settings for the above | — |
| `REDIS_HOST` / `REDIS_PORT` / `REDIS_PASSWORD` | Redis (queues) | `localhost:6379` |
| `BACKUP_STORAGE_PATH` | Local backup dir — keep it **outside the web root**, `0700` (enforced by the app) | `./backups` |
| `HEARTBEAT_INTERVAL_MINUTES` | DB heartbeat check interval | `5` |
| `STORAGE_ALERT_THRESHOLD_PERCENT` | Storage usage alert threshold | `80` |
| `S3_STORAGE_BUDGET_GB` | S3 budget for threshold alerts (S3 has no quota) | — |
| `PASSWORD_CHANGE_LOCKDOWN_HOURS` | Sign-in lock after password change (`0` disables) | `2` |
| `PASSKEY_RP_ID` / `PASSKEY_EXTRA_ORIGINS` | WebAuthn relying-party config (auto-derived if unset) | — |
| `DEFAULT_RETENTION_DAYS` / `DEFAULT_RETENTION_COUNT` | Fallback retention for schedule-less connections | `30` / off |
| `RETENTION_SWEEP_CRON` | Daily global retention sweep | `30 3 * * *` |
| `CLIENT_URL` | Frontend URL (CORS) | `http://localhost:5173` |
| `DB_GATEWAY_PORT` | Port of the database access gateway (unset = off) | — |
| `DB_GATEWAY_TLS_CERT` / `DB_GATEWAY_TLS_KEY` | Certificate (full chain) and key for the gateway | — |
| `DB_GATEWAY_PUBLIC_HOST` | Host name shown to people for connecting | host of `FRONTEND_URL` |
| `DB_GATEWAY_LOG_MAX_MB` | The most the query log takes up; past it the oldest statements go (0 = no limit) | `1000` |
| `DB_GATEWAY_MAX_CONNECTIONS` | The most gateway connections at once (logged in or not) | `500` |
| `DB_GATEWAY_TRUST_PRIVATE_NETWORK` | Let the gateway give a database the password when it is not vouched for (no SSL CA, no SSH tunnel) | `false` |
| `DB_GATEWAY_ADVERTISED_VERSION` | The version every client is greeted with | `8.0.40` |

> Storage backends (S3 / Google Drive), notification channels, and the **backup encryption passphrase** are configured in the app's Settings UI — not env vars — and are stored encrypted in the database.

---

## 🔐 Security & Data Safety — read this before production

1. **Backup encryption is passphrase-based.** If you lose the passphrase *and* the app database, encrypted backups are **unrecoverable by design**. Keep an offline copy of the passphrase.
2. **Never rely on DbBackup as your only backup.** Keep an independent copy of critical data and periodically test restores.
3. **KMS kill switch** protects *credentials*: if the KMS key/IAM is revoked, stored credentials cannot be decrypted anywhere — but backup files encrypted with your passphrase remain recoverable with the passphrase.
4. **Lock down the host**: backups directory must never be web-accessible (see the nginx notes in `.env.example`), and the backup encryption passphrase should differ from your login password.

Despite all of this, **security features reduce risk — they do not guarantee outcomes, and they create no liability for the authors.** See [TERMS_OF_SERVICE.md](TERMS_OF_SERVICE.md) and [SECURITY.md](SECURITY.md).

### Database TLS (SSL) settings

| Connection settings | What happens |
|---|---|
| SSL off | Driver and CLI defaults (unchanged) |
| SSL on, no CA certificate | Encryption is **required**, but the server certificate is **not verified**. Test Connection shows a warning. |
| SSL on + CA certificate | Encryption required **and** the certificate is verified against the CA, including the host name |
| + client certificate and key | Sent for mutual TLS |

These settings apply to everything: backups and restores (`pg_dump`, `psql`, `pg_restore`, `mysqldump`, `mariadb-dump`, `mysql`, `mongodump`, `redis-cli`), migrations, exports, sync and verification. For Redis the app makes the TLS connection itself and hands `redis-cli` a private local socket, because `redis-cli` checks the certificate chain but not the host name (earlier versions ignored SSL for Redis and sent the password and the snapshot in plain text). Paste your provider's CA certificate (for example the AWS RDS or DigitalOcean CA bundle) into the connection to get full verification. Through an SSH tunnel, PostgreSQL still checks the real host name; MySQL/MariaDB clients can only check the certificate chain there, and the tunnel is protected by its pinned host key.

### SSH host keys

The first successful connection through an SSH tunnel **pins** the server's host key fingerprint (`SHA256:…`, shown in the connection's settings). Every later connection must present the same key, otherwise it is refused before any database traffic is sent. If the SSH server was reinstalled or its key rotated, confirm the new fingerprint with its admin (`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the server), then click **Forget SSH host key**. Changing the SSH host or port also clears the pin.

### Disaster recovery: what to keep off this server

If the DbBackup server is lost, you need these to get your backups back:

1. **The encryption key(s)** from `server/.env`: `ENCRYPTION_KEY` / `ENCRYPTION_KEY_PRIMARY` / `ENCRYPTION_KEY_V*` (or, with the KMS option, `KMS_WRAPPED_MASTER_KEY` plus access to the KMS key). Every saved connection password, SSH key and storage credential is encrypted with them. Store a copy in a password manager or vault, **not** next to the backups.
2. **The backup encryption passphrase**, if backup encryption is on (Settings → Storage). Without it, `.enc` backups cannot be decrypted.
3. **A regular dump of the app's own PostgreSQL database** (connections, schedules, backup history, users). Example cron job on the server:

   ```bash
   # /etc/cron.d/dbbackup-appdb — daily at 02:15, keep 14 days, then copy off-site
   15 2 * * * dbbackup pg_dump "$DATABASE_URL" -Fc -f /var/backups/dbbackup-app-$(date +\%F).dump && find /var/backups -name 'dbbackup-app-*.dump' -mtime +14 -delete
   ```

   Copy `/var/backups` to another machine or bucket (for example `rclone sync` or `aws s3 sync`). The dump contains only encrypted credentials, so it is useless without item 1, and item 1 is useless without it: keep them in **different** places.
4. **The backup files** themselves: use S3 or Google Drive storage, or copy the local backup directory off-site.

To recover on a new server: install DbBackup, put the same encryption key(s) in `server/.env`, restore the app database with `pg_restore -d "$DATABASE_URL" --clean dbbackup-app-YYYY-MM-DD.dump`, run `npx prisma migrate deploy`, and start the app. Test this once on a spare machine before you need it.

### Uptime monitoring

`GET /health` checks the app database, Redis and the queue workers. It returns **200** with `"status": "ok"` when all are fine and **503** with the failing check otherwise:

```json
{ "status": "ok", "uptimeSeconds": 8123, "checks": { "database": { "ok": true, "latencyMs": 2 }, "redis": { "ok": true, "latencyMs": 1 }, "workers": { "ok": true } } }
```

The app's own alerts (email, Slack, …) cannot fire if the server itself is down, so add an external monitor: in UptimeRobot, Better Stack or similar (free plans are enough), create an HTTP(S) monitor for `https://your-dbbackup-host/health` that alerts on any non-200 status, checked every 1–5 minutes. The endpoint needs no login and returns no secrets.

### Authentication & sessions

- The **refresh token** is delivered in an `httpOnly`, `SameSite=Strict` cookie scoped to `/api/auth` — never readable by JavaScript and never sent cross-site. The SPA only holds the short-lived (15 min) access token. Refresh and logout also require a custom `X-DBBK-CSRF` header that browsers send only same-origin (CSRF defence).
- **Changing your password** and **"revoke all sessions"** bump a per-user token version, so every outstanding access token stops working immediately — not after its 15-minute expiry.
- JWTs are verified with a pinned algorithm (`HS256`).

> After deploying this version everyone is signed out once (the refresh token moved into a cookie) — just log in again.

### Reverse proxy and client IP

Set **`TRUST_PROXY`** to the exact number of proxy hops in front of the app: `1` for a single nginx, `2` for Cloudflare + nginx, or an IP/subnet. Rate limiting, login lockout and audit logs all use `req.ip`; a wrong hop count lets a client spoof it with `X-Forwarded-For` and evade the lockout. Don't expose the Node port directly to the internet when `TRUST_PROXY` is on.

### SSH key files

If a connection reads its SSH key from a file (`sshPrivateKeyPath`), set **`SSH_KEY_DIR`** so those paths are confined to one directory. Without it the server would read whatever absolute path the connection names. Important if more than one person can create connections.

### App database password (Docker)

`docker-compose.yml` requires **`DB_PASSWORD`** in your `.env` (`openssl rand -hex 32`) for the app database. Earlier versions defaulted it to `dbbackup`. If your install was created with that default, Postgres keeps the password it was first started with: set `DB_PASSWORD=dbbackup` to start as before, then change it in both places:

```bash
docker compose exec postgres psql -U dbbackup -c "ALTER USER dbbackup PASSWORD '<new password>'"
```

Then put the new value in `DB_PASSWORD` and run `docker compose up -d`.

### Where connections may point

The install owner (the first account, which registration locks after, or an admin) can point a connection anywhere, including a database on the same machine. Other accounts cannot reach the DbBackup server itself (loopback and link-local addresses) or the app's own Postgres and Redis (`DATABASE_URL`, `REDIS_HOST`/`REDIS_PORT`). The check runs when a connection is saved and again each time it is used. For connections without SSL the checked address is the one used, so a DNS answer that changes in between cannot redirect it. Through an SSH tunnel, the SSH host is checked.

### Redis password

Redis holds the job queues. `docker-compose.yml` requires **`REDIS_PASSWORD`** in your `.env` (`openssl rand -hex 32`) and starts Redis with it. Without Docker, set `requirepass` in your Redis configuration and the same value as `REDIS_PASSWORD` in `server/.env`. Job data never holds connection credentials (workers read and decrypt them from the app database when they run), but an open Redis still lets anything that reaches it read and change the queues.

### Rotating the encryption key

Stored credentials are encrypted with `ENCRYPTION_KEY_PRIMARY` (or `ENCRYPTION_KEY` when it is the only key). To replace the key, for example because it was copied from `server/.env.example` (older versions shipped `0101…` and `0000…` there, and the app now refuses them in production):

1. Generate a new key: `openssl rand -hex 32`.
2. Keep the old key so it can still read what it encrypted:
   - if it is in `ENCRYPTION_KEY_PRIMARY`, move it to the next free `ENCRYPTION_KEY_V<n>` (`ENCRYPTION_KEY_V1` if you have none);
   - if it is in `ENCRYPTION_KEY`, leave it there.
3. Set the new key as `ENCRYPTION_KEY_PRIMARY` and restart the app. New values use it; old ones are still read with the old key. If `JWT_ACCESS_SECRET`/`JWT_REFRESH_SECRET` are not set, they are derived from this key, so everyone is signed out.
4. Re-encrypt every stored credential with the new key:
   - Docker: `docker compose exec dbbackup sh -c "cd server && node dist/scripts/reencrypt-credentials.js"`
   - Otherwise, in `server/` (after `npm run build`): `npm run reencrypt`

   It prints how many values it rewrote, and lists any that no configured key can decrypt (those are left as they are, and it exits with an error).
5. Once it reports that every credential uses the primary key, remove the old key from the configuration and restart.

If the old key was a published example, anyone who had a copy of the app database could decrypt it: after rotating, also change the database passwords, SSH keys and storage credentials stored in the app.

### Super admin

A `role` column (`USER` / `ADMIN`) controls who manages the SaaS itself. The **earliest-created user is promoted automatically by a migration** (that's the owner — registration locks after them); optionally set **`ADMIN_EMAIL`** to promote (or hand the role to) a different account at startup — idempotent, audit-logged.

Admins get a **Super Admin** page in the app (`/admin`): platform-wide stats (users, connections, backups, storage), a searchable/suspendable user list, and a read-only **support view** of any user's connections, backups, MCP keys and recent activity. Server-side, `requireAdmin` guards `/api/admin/*` behind `authenticate`, a stricter rate limit, and per-request role re-checks (a suspended or demoted admin loses access on their next request).

What the admin can and cannot see — deliberate guardrails:

- ✅ User profiles, connection **metadata** (name/type/host/db), backup file names, sizes and statuses, MCP key names/prefixes/usage
- ❌ Database passwords, SSH/TLS private keys, backup `filePath`/`storageKey`, MCP key hashes — masked or omitted at the API
- ✅ Add a user (public registration stays closed) and reset a non-admin user's password, which signs them out everywhere. An admin who sets a password can sign in as that user, so both actions are audit-logged
- ❌ No user deletion, no role-granting UI (role changes only via migration/`ADMIN_EMAIL`)

Every admin action is audit-logged (`ADMIN_VIEW_USER`, `ADMIN_CREATE_USER`, `ADMIN_RESET_PASSWORD`, `ADMIN_SUSPEND`, `ADMIN_REACTIVATE`, `ADMIN_ACCESS_DENIED`, `ADMIN_PROMOTED`).

### Database access gateway

The **Database access** page gives a person their own login to a MySQL or MariaDB
database, like a small [Teleport](https://goteleport.com/docs/enroll-resources/database-access/) or
[Warpgate](https://github.com/warp-tech/warpgate) built into DbBackup:

- They connect any MySQL client (DBeaver, DbGate, `mysql`) to DbBackup's gateway with the user and
  password shown once when the access is created. TLS is required. They get no SSH access and never
  see the database's own credentials.
- Clients are greeted with a fixed version (`DB_GATEWAY_ADVERTISED_VERSION`), never the database's
  own: they get it before they log in.
- DbBackup creates a database user for each access with exactly the chosen rights (e.g. `SELECT`
  only, or only some tables) and logs in as it, through the connection's SSH tunnel when it has one.
  The rights are enforced by the database itself; the gateway also refuses switching users,
  replication and server commands, and does not allow `LOAD DATA LOCAL`.
- The person cannot give that database user a password of their own. On MySQL 8.0.13 and later it
  is created with `PASSWORD REQUIRE CURRENT`, so the database refuses every way of asking (they
  never know the current one). MariaDB and older MySQL have no such setting: there the gateway
  refuses `SET PASSWORD`, `ALTER USER` and `RENAME USER` wherever it can see them (after comments,
  in any statement of a query, in stored programs, in `PREPARE` and in prepared statements), but a
  statement put together at run time from variables gets past it. Such a password only works from
  the address DbBackup connects from, stops working while the access is off, and is replaced when
  the access is turned on again or gets a new password.
- The text of every query and prepared statement they send is logged with the session (who, from
  where, which client), read in the character set the session uses, with the values sent for a
  prepared statement (as bytes), the commands that change the session, and the database a login
  picks. How the database answered each statement is logged too (OK, or the error code and
  message). Long leading comments are left out, so that they cannot hide the statement. The log is
  kept `DB_GATEWAY_LOG_DAYS` days and up to `DB_GATEWAY_LOG_MAX_MB` (1000 MB): past that, its
  oldest statements go.
- Turning an access off, changing its rights, a new password or its end date ends its open
  sessions at once, also for a login still in progress. Removing it also drops its database user,
  so a connection with accesses on it cannot be deleted until they are removed. Suspending an
  account ends the access it gave.
- While an access is off (turned off, past its end date, or its owner suspended), its database
  user is locked (`ACCOUNT LOCK`), loses all its rights, and its connections to the database are
  ended. Its scheduled events are turned off, keeping it as their definer. Turned on again, it gets
  its rights back, a new password, and the events DbBackup turned off (not ones the person turned
  off). End dates, suspensions and changes DbBackup could not make at once (the database was
  unreachable) are applied within 30 seconds, and retried every 5 minutes, also with the gateway
  itself off.
- Write rights cannot be given on a write-protected connection, nor on the target of a running live
  sync (anything written there would be overwritten). When protection or a live sync is turned on
  later, accesses with write rights pause until it is off again: the database user keeps only its
  read rights and is locked, and its events are turned off.
- A whole-database grant covers that database only. In MySQL's `GRANT ... ON db.*`, `_` and `%` are
  wildcards, so DbBackup escapes them: `shop_db` does not also cover `shop-db`.
- With the "Everything in this database" preset, views, triggers, routines and events a person creates
  keep their database user as their definer, and run with its rights. While the access is off or
  paused they stop working (the user has no rights then), and after it is removed they fail with
  "definer does not exist", until they are changed or removed on the database. For a trigger that
  means the statements that set it off fail as well: turning off such an access says which
  triggers it has.
- The connection's database user must be allowed to create users and to give the chosen rights
  (`CREATE USER` and the rights `WITH GRANT OPTION`, e.g. `root`).

To turn it on, set in `server/.env` and restart DbBackup:

```
DB_GATEWAY_PORT=3307
DB_GATEWAY_TLS_CERT=/www/server/panel/vhost/cert/dbbackup.example.com/fullchain.pem
DB_GATEWAY_TLS_KEY=/www/server/panel/vhost/cert/dbbackup.example.com/privkey.pem
```

(the paths above are where aaPanel keeps a site's Let's Encrypt certificate; renewals are picked up
without a restart). Then allow the port in the server's firewall.

The login details DbBackup shows tell clients to **verify** the gateway's certificate
(`ssl-mode=VERIFY_IDENTITY`). Without that, a client only encrypts: anyone in between could present
their own certificate and receive the access password. MySQL clients verify only against a CA file
they are given, so the login details come with **dbbackup-gateway-ca.pem** to download and pass on.
It is the root the certificate chain ends at: the public root for a Let's Encrypt (or other public)
certificate, or the certificate itself when it is self-signed. The host clients are told to use
(`DB_GATEWAY_PUBLIC_HOST`, or the host of `FRONTEND_URL`) must be one the certificate is for. When
there is no certificate, no root can be found, or the host does not match, the details fall back to
`REQUIRED` and say why. Failed logins are limited per
address (10 in 15 minutes; per IPv6 block; 20 at the most per window, parallel attempts included),
and at most `DB_GATEWAY_MAX_CONNECTIONS` connections (500 by default) are open at once, logged in or
not. A session is ended after 100 commands the gateway refuses. These limits go by the address of
each client's own connection: do not put the gateway behind a TCP proxy that hides client addresses,
or every client counts as one.

When the gateway cannot reach or log in to the database, the person gets a reference number and the
reason is in the server log. One case to know about: MySQL 8 asks for the password itself the first
time it sees a user. The gateway gives it only to a database that is vouched for: reached through
the connection's SSH tunnel, or over SSL with the connection's CA set. Over a plain connection, or
over SSL without a CA, anyone on the way could answer in the database's place and read the
password, so there the login is refused. Set the CA or use the tunnel, or, on a network you know is
private, set `DB_GATEWAY_TRUST_PRIVATE_NETWORK=true`.

#### AI access (MCP) for an access

Each access can turn on **AI access**: a token that works for that access only, at `POST /mcp/db`,
with three tools (`list_tables`, `describe_table`, `run_query`). The page shows setup snippets for
the common AI agents.

- Queries go through the gateway as the access, so they get the same database user and rights, the
  gateway's own checks, the connection limit, the end date and the query log. Sessions are marked
  **AI (MCP)**, and every tool call is audited.
- `run_query` runs the SQL the agent sends, as given. What limits it is the access's rights: give
  an AI access read-only rights unless it is meant to write.
- **Only through MCP** refuses password logins for the access.
- Each answer holds at most the access's row limit (500 by default) and about 1 MB, with long
  values cut. A query may take 30 seconds, and one statement runs at a time.
- The token is shown once and stored as a SHA-256 hash. A new token, turning AI access off, or
  switching to MCP only closes the affected sessions.

**Column rules** keep an access's AI sessions from reading personal data and secrets in full. Per
column:

- **Starred**: the value comes back as `ham***@c***.com`. It can still be filtered on.
- **Hidden**: a statement that names the column is refused before it reaches the database, and
  `SELECT *` answers `[hidden]` for it.

The rule follows the table and column the database names for each answer column, so an alias, a
join or `SELECT *` changes nothing. Optionally, anything in an answer that looks like an e-mail
address or a token is starred as well.

Column rules are applied by the MCP endpoint only. The database user's rights are unchanged, so a
login with the access's password still reads those columns in full: turn on **Only through MCP**
when the access is meant for an AI alone.

### Storage quotas & connection limits

Every user gets a **storage quota — 1 GB free by default** (null = unlimited). It counts the user's COMPLETED backups across all providers (local disk, S3, Google Drive); retention cleanup frees space automatically.

Users also get a **connection limit — 5 free by default** (null = unlimited). Creating the (N+1)th connection is rejected with 403, and config-bundle imports that would exceed the limit fail atomically before creating anything.

Backups are also capped by a **max retention period — 30 days free by default** (null = unlimited, admin presets: 7/14/30/60/90/180/365). Schedules above the cap are rejected at save time (403), the daily sweep clamps existing schedules to the cap, and bundle imports with longer retentions are rejected up front — backups are never deleted sooner than a bundle promised.

- **Over quota**: new backups are rejected — instantly on the API when already over, and in the backup worker once the dump size is known (covering manual, scheduled and MCP-triggered backups). The dump is discarded and the backup is marked FAILED with a clear message; quota failures do **not** retry.
- **Near-limit alert**: at the same threshold as storage alerts (default 80%, `STORAGE_ALERT_THRESHOLD_PERCENT`), throttled to once per 24h, delivered through every configured notification channel.
- **Admin control**: Super Admin → user detail → Storage quota, Connection limit and Max retention period editors (set a value or Unlimit). Changes are audit-logged (`ADMIN_SET_QUOTA`, `ADMIN_SET_CONNECTION_LIMIT`, `ADMIN_SET_RETENTION_LIMIT`).

### Securing your environment file (.env)

An env file always holds *some* plaintext bootstrap secrets — that's unavoidable — but you can shrink the blast radius:

1. **Permissions & ownership** — only the app user may read it:
   ```bash
   chmod 600 /www/wwwroot/dbbackup.hamza.codes/DbBackup/server/.env
   chown <app-user>:<app-user> .../.env
   ```
   The app audits this at boot and warns in the logs when the file is group/world readable.
2. **Fewer secrets in the file** — `JWT_ACCESS_SECRET` / `JWT_REFRESH_SECRET` are **optional**: when unset they are derived from the master encryption key. Delete those two lines from `.env` (note: existing sessions re-login once after the switch).
3. **Master key off the disk** — set up the KMS kill switch (`KMS_WRAPPED_MASTER_KEY`, see `server/.env.example`): the credential-encryption master key lives only in AWS KMS and process memory. With JWT secrets derived from it, a stolen `.env` + stolen database no longer decrypt anything.
4. **What still must stay in `.env`**: the app's own `DATABASE_URL` (Postgres for DbBackup), Redis, port — treat the server itself as the perimeter for these; rotate them in [INCIDENT_RESPONSE.md](INCIDENT_RESPONSE.md) if in doubt.
5. **Never commit it** (already gitignored), never copy it into backups/notes, and avoid editing it over unencrypted channels.

---

## 📡 API Endpoints

### Authentication

| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/api/auth/register` | Create a new account |
| `POST` | `/api/auth/login` | Login and receive tokens |
| `POST` | `/api/auth/logout` | Revoke refresh token |
| `POST` | `/api/auth/refresh` | Refresh access token |
| `GET` | `/api/auth/me` | Get current user |
| `POST` | `/api/auth/change-password` | Change password (starts the sign-in cool-down) |
| `GET` | `/api/auth/sessions` | List active sessions (device, IP, login time) |
| `DELETE` | `/api/auth/sessions/:id` | Revoke one session |
| `DELETE` | `/api/auth/sessions` | Revoke all sessions (log out everywhere) |
| `GET` | `/api/auth/passkey/list` | List registered passkeys |
| `POST` | `/api/auth/passkey/register/options` + `/verify` | Register a passkey |
| `DELETE` | `/api/auth/passkey/:id` | Remove a passkey |
| `POST` | `/api/auth/passkey/login/options` + `/verify` | Passwordless passkey login |

### Connections

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/connections` | List all connections |
| `POST` | `/api/connections` | Create a new connection |
| `PUT` | `/api/connections/:id` | Update a connection |
| `DELETE` | `/api/connections/:id` | Delete a connection |
| `POST` | `/api/connections/:id/test` | Test connection |
| `GET` | `/api/connections/:id/info` | Get database schema info |

### Backups

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/backups` | List all backups |
| `POST` | `/api/backups` | Trigger a manual backup |
| `GET` | `/api/backups/:id/progress` | Backup progress (SSE) |
| `POST` | `/api/backups/:id/verify` | Verify backup integrity (works for S3-stored backups too) |
| `GET` | `/api/backups/:id/download` | Download backup file (streams from S3 if needed) |
| `DELETE` | `/api/backups/:id` | Delete a backup (removes the S3 object too) |

### Restores

| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/api/restore` | Queue a restore job — returns `202` with a `jobId` |
| `GET` | `/api/restore/:jobId/progress` | Restore progress (SSE) |

### Schedules

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/schedules` | List all schedules |
| `POST` | `/api/schedules` | Create a schedule |
| `PUT` | `/api/schedules/:id` | Update a schedule |
| `DELETE` | `/api/schedules/:id` | Delete a schedule |

### Migrations

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/migrations` | List all migrations |
| `POST` | `/api/migrations` | Start a migration |
| `GET` | `/api/migrations/:id` | Get migration details |
| `GET` | `/api/migrations/:id/progress` | Get migration progress (SSE) |
| `POST` | `/api/migrations/:id/verify` | Verify migration results |
| `DELETE` | `/api/migrations/:id` | Delete a migration |

### Exports

| Method | Endpoint | Description |
|---|---|---|
| `POST` | `/api/connections/:id/export` | Export a table (JSON, CSV, or SQL) |

### Settings & Other

| Method | Endpoint | Description |
|---|---|---|
| `GET/PUT` | `/api/notifications` | Notification settings |
| `POST` | `/api/notifications/test` | Send test notification |
| `GET/PUT` | `/api/storage` | Storage settings (S3 / Google Drive / backup encryption passphrase) |
| `POST` | `/api/storage/test` | Test storage connection (+ S3 bucket privacy probe) |
| `GET` | `/api/storage/usage` | Local / Drive / S3 usage vs threshold |
| `GET` | `/api/audit` | Activity log (filter by action / resource / date) |
| `GET` | `/api/connections/:id/heartbeat` | Heartbeat status, uptime %, history |
| `GET` | `/api/monitors` | All monitors with their current level |
| `GET` | `/api/monitors/connection/:connectionId` | Monitors of one connection |
| `PUT` | `/api/monitors/connection/:connectionId/:kind` | Turn a monitor on or off, change its thresholds |
| `POST` | `/api/monitors/connection/:connectionId/check` | Check a connection's monitors now |
| `GET` | `/api/monitors/:id/history` | A monitor's history |

---

## 🔄 Updating an existing deployment

```bash
git pull
npm ci                       # exact dependencies from package-lock.json
npm run build                # client + server
(cd server && npx prisma migrate deploy)   # apply pending migrations (required)
pm2 restart dbbackup         # or start it the first time: pm2 start ecosystem.config.cjs && pm2 save
```

### Running with pm2

Use the included [`ecosystem.config.cjs`](ecosystem.config.cjs). It runs `server/dist/index.js` from the `server/` folder (so `server/.env` is read) with `NODE_ENV=production`, in **fork mode with one instance**.

> **Do not use cluster mode or `instances > 1`.** Passkey challenges, login lockouts, rate limits, real-time sync polling and restore drills are kept in process memory; a second process splits that state. Every pm2 instance other than the first refuses to start and logs why (override only if you know what you are doing: `ALLOW_MULTIPLE_INSTANCES=true`).

If you started the app another way before, switch once with `pm2 delete <old-name> && pm2 start ecosystem.config.cjs && pm2 save`.

Backwards compatibility: existing connections, backups, and unencrypted backups keep working; legacy encryption keys still decrypt existing rows; unencrypted backups remain readable alongside encrypted ones.

> After deploying behind nginx, set `PASSKEY_RP_ID` (and ideally forward `Host` / `X-Forwarded-*` headers) — see [SECURITY.md](SECURITY.md) and `server/.env.example`.

---

## 🐳 Docker Services

**`docker-compose.yml`** (the full app, see [Quick start with Docker](#-quick-start-with-docker)):

| Service | Image | Host Port |
|---|---|---|
| DbBackup | `ghcr.io/hamzasgd/dbbackup` | `3001` (`APP_PORT`) |
| PostgreSQL | `postgres:16-alpine` | not published |
| Redis | `redis:7-alpine` | not published |

**`docker-compose.dev.yml`** (for running from source):

| Service | Image | Host Port |
|---|---|---|
| PostgreSQL | `postgres:16-alpine` | `127.0.0.1:5433` |
| Redis | `redis:7-alpine` | `127.0.0.1:6379` |

All services include health checks and persistent Docker volumes.

---

## 📝 Scripts

### Root

| Command | Description |
|---|---|
| `npm run dev` | Start server + client concurrently |
| `npm run build` | Build server + client for production |
| `npm run install:all` | Install all workspace dependencies |

### Server (`cd server`)

| Command | Description |
|---|---|
| `npm run dev` | Start dev server with tsx watch |
| `npm run build` | Compile TypeScript |
| `npm start` | Run compiled server |
| `npm run prisma:generate` | Generate Prisma client |
| `npm run prisma:migrate` | Run database migrations |
| `npm run prisma:studio` | Open Prisma Studio |
| `npm test` | Unit tests (no database needed) |
| `npm run test:integration` | Prisma integration tests against `TEST_DATABASE_URL` (tables are wiped) |
| `npm run test:e2e` | End-to-end tests against real databases and CLI tools — see [server/src/test/e2e/README.md](server/src/test/e2e/README.md) |

### Client (`cd client`)

| Command | Description |
|---|---|
| `npm run dev` | Start Vite dev server |
| `npm run build` | Build for production |
| `npm run preview` | Preview production build |

---

## 🤝 Contributing

1. Fork the repository
2. Create a feature branch (`git checkout -b feature/my-feature`)
3. Commit your changes (`git commit -m 'Add my feature'`)
4. Push to the branch (`git push origin feature/my-feature`)
5. Open a Pull Request

---

## 📄 License

This project is licensed under the [MIT License](LICENSE).

---

## ⚠️ USE AT YOUR OWN RISK — NO WARRANTY, NO RESPONSIBILITY

> **This software is provided "AS IS" without warranty of any kind.** The authors are **NOT responsible — under any circumstances — for any data loss, data corruption, data leakage, failed backups, failed restores, broken databases, downtime, lost profits, or any other damage** arising from the use of this software. This includes situations involving the software's security features — see [TERMS_OF_SERVICE.md](TERMS_OF_SERVICE.md) (you accept these terms by using the software).
>
> **You are the operator.** DbBackup is self-hosted software that *you* deploy and manage. Before trusting it with production data:
> - **Never rely on it as your only backup** — keep an independent backup strategy.
> - **Verify backups and test restores** regularly (a backup you haven't restored is not a backup).
> - **Secure your own infrastructure** — server, encryption keys, and third-party accounts are your responsibility.
>
> The project takes security seriously (see [SECURITY.md](SECURITY.md)) — but security features **reduce** risk, they do **not** guarantee outcomes, and they create **no liability** for the authors. See the [LICENSE](LICENSE) for the full MIT disclaimer.
>
> 📄 Legal: [Terms of Service](TERMS_OF_SERVICE.md) · [Security Policy & vulnerability reporting](SECURITY.md) · [Incident response runbook](INCIDENT_RESPONSE.md) · [License](LICENSE)
