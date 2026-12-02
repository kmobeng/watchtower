# WatchTower

An uptime monitoring and incident management backend. Register a URL;
checkers in one or more regions probe it on a schedule; a quorum of regions
decides when it is really down; an incident opens, escalates through email and
SMS on-call channels, and resolves itself when the service recovers.

Built with **NestJS 11**, **PostgreSQL 16** (Prisma 7), **Redis 7**, **BullMQ**
and **Socket.IO**.

---

## Features

- **Multi-region checks.** One queue and one worker per region. A monitor is
  declared down only when a majority of regions with recent results agree,
  so one checker's bad network does not page anyone.
- **Incidents with a lifecycle.** Opened and resolved automatically, with
  downtime accounting, acknowledgement, and a database guarantee of one open
  incident per monitor.
- **Escalation policies.** "Email the on-call now, text the lead after 15
  minutes": time-based steps that stop as soon as someone acknowledges.
- **Reliable notifications.** Transactional outbox plus a per-step delivery
  table: alerts survive crashes and are never sent twice for the same step.
- **Flapping detection.** A monitor that keeps toggling stops paging until it
  settles.
- **Uptime history.** Hourly and daily rollups, kept after raw check data is
  deleted.
- **Live dashboard.** Socket.IO feed of incident events, scoped per user.
- **Public status pages.** Embeddable, unauthenticated uptime and incident
  history by slug.
- **Security built in.** Rotating refresh tokens in httpOnly cookies, token
  revocation, rate limiting, email verification, and protection against
  monitors being aimed at internal addresses (SSRF).

## How it works

```
 client ──HTTP/WS──► API process ── schedules ──► BullMQ queue per region
                       │  ▲                              │
                       │  │ Redis pub/sub                ▼
                       │  └──────────────────── Worker process (one per region)
                       ▼                          probe URL → store check →
                  PostgreSQL ◄─────────────────── quorum → open/resolve incident
                       │
        escalation sweep → outbox → email / SMS delivery
```

- The **API** (`src/main.ts`) serves REST and WebSocket traffic and runs every
  background job: escalation, notification delivery, rollups and retention.
- The **worker** (`src/worker.ts`) only probes URLs for its own region and
  decides when incidents open or resolve. Scale it per region.

## Quick start

Requires Docker. Node.js 24 is needed only to run outside Docker.

```bash
git clone <this repo> && cd watchtower

# Two different random secrets. Compose will not start without them.
echo "JWT_SECRET=$(openssl rand -hex 32)" >> .env
echo "REFRESH_JWT_SECRET=$(openssl rand -hex 32)" >> .env

docker compose up --build
```

| Service                             | URL                          |
| ----------------------------------- | ---------------------------- |
| API                                 | http://localhost:3000/api/v1 |
| Health check                        | http://localhost:3000/health |
| Mailpit (captures every email sent) | http://localhost:8025        |

Then register, verify your email with the code that arrives in Mailpit, and
create a monitor:

```bash
API=http://localhost:3000/api/v1

TOKEN=$(curl -s -X POST $API/auth/register -H 'Content-Type: application/json' \
  -d '{"email":"you@example.com","password":"Password123!","name":"You"}' | jq -r .token)

TOKEN=$(curl -s -X POST $API/auth/verify-email/<code-from-mailpit> \
  -H "Authorization: Bearer $TOKEN" | jq -r .token)

curl -X POST $API/monitors -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com","intervalSeconds":60}'
```

### Running the app outside Docker

```bash
docker compose up -d postgres redis mailpit
cp .env.example .env          # set JWT_SECRET and REFRESH_JWT_SECRET
npm install
npx prisma migrate dev && npx prisma generate

npm run start:dev             # API
npm run start:worker:dev      # worker (second terminal; checks need it)
```

## API

All routes are under `/api/v1` except the two probes. Send the access token
as `Authorization: Bearer <token>`; the refresh token travels in an httpOnly
cookie. Responses look like `{ "success": true, "data": ... }`, and errors
like `{ "success": false, "message": "..." }`.

Auth column: **None** = public, **JWT** = signed in, **Verified** = signed in with a verified email, **Cookie** = needs only the refresh cookie.

| Method   | Path                               | Auth     | Notes                                                 |
| -------- | ---------------------------------- | -------- | ----------------------------------------------------- |
| `POST`   | `/auth/register`                   | None     | `email`, `password` (≥ 8), `name`; emails a code      |
| `POST`   | `/auth/login`                      | None     | Returns an access token, sets refresh cookie          |
| `POST`   | `/auth/refresh`                    | Cookie   | Rotates the refresh cookie, new access token          |
| `POST`   | `/auth/logout`                     | JWT      | Ends this session                                     |
| `POST`   | `/auth/logout-all`                 | JWT      | Ends every session                                    |
| `POST`   | `/auth/forgot-password`            | None     | Emails a reset link (always `200`)                    |
| `POST`   | `/auth/reset-password/:token`      | None     | `password`; logs out every session                    |
| `POST`   | `/auth/request-email-verification` | JWT      | Sends a new 6-digit code                              |
| `POST`   | `/auth/verify-email/:code`         | JWT      | Returns a new, verified access token                  |
| `POST`   | `/monitors`                        | Verified | Create and schedule a monitor                         |
| `GET`    | `/monitors?page&limit`             | Verified | Paginated list                                        |
| `GET`    | `/monitors/:id`                    | Verified |                                                       |
| `PATCH`  | `/monitors/:id`                    | Verified |                                                       |
| `DELETE` | `/monitors/:id`                    | Verified |                                                       |
| `GET`    | `/monitors/:id/uptime`             | Verified | `granularity=hour\|day`, `from`, `to`, `region`       |
| `GET`    | `/incidents?monitorId&page&limit`  | JWT      |                                                       |
| `POST`   | `/incidents/:id/acknowledge`       | JWT      | Stops escalation                                      |
| `*`      | `/notification-channels[/:id]`     | Verified | CRUD; `type` `EMAIL` or `SMS`                         |
| `*`      | `/escalation-policies[/:id]`       | Verified | CRUD; ordered `{afterMinutes, notifyChannelId}` steps |
| `GET`    | `/status-pages`                    | Verified | Your pages                                            |
| `POST`   | `/status-pages`                    | Verified | `slug`, `monitorIds`, `isPublic`, `title`             |
| `PATCH`  | `/status-pages/:id`                | Verified |                                                       |
| `DELETE` | `/status-pages/:id`                | Verified |                                                       |
| `GET`    | `/status-pages/:slug`              | None     | Public page; CORS-enabled                             |
| `GET`    | `/` and `/health` (no prefix)      | None     | Liveness and readiness probes                         |

Live incident events are on the Socket.IO
namespace `/dashboard` (pass the access token as `auth.token`).

**Monitor fields:** `url` (required), `intervalSeconds` 60–86400 (required),
`method` `GET`/`HEAD`/`POST`, `timeoutMs` 1000–30000 (default 10000),
`responseTimeThresholdMs`, `failureThreshold` 1–10 (default 3),
`escalationPolicyId`.

Rate limits are per IP: 200 requests per minute overall, stricter on auth
routes (for example 5 logins per 15 minutes).

## Scripts

| Command                                          | What it does                                |
| ------------------------------------------------ | ------------------------------------------- |
| `npm run start:dev` / `npm run start:worker:dev` | API / worker with reload                    |
| `npm run build` / `npm run start:prod`           | Production build / start API                |
| `npm test`                                       | Unit tests (no services needed)             |
| `npm run test:e2e`                               | End-to-end tests (needs Postgres and Redis) |
| `npm run lint` / `npm run format`                | ESLint / Prettier                           |
| `npm run rollup:backfill`                        | Rebuild uptime rollups for a time range     |

## Configuration

Every variable is described in [`.env.example`](.env.example). For production
you must set `JWT_SECRET` and `REFRESH_JWT_SECRET` (the app refuses to start
with weak or missing secrets), `APP_URL` (your frontend), `EMAIL_PROVIDER` and
`SMS_PROVIDER` with their credentials, and `WS_CORS_ORIGIN`.

## Project layout

```
src/
  auth/  monitors/  checks/  incidents/  escalation-policies/
  notification-channels/  incident-notifications/  notification/  outbox/
  flapping/  rollups/  retention/  status-pages/  dashboard/  health/
  redis/  common/
prisma/        schema and migrations
test/          end-to-end suites
```
