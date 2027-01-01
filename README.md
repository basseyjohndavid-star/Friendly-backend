# Freendly Backend

Node.js + TypeScript + Fastify API for the Freendly / Friendly app.

## Stack

- Fastify + TypeScript
- PostgreSQL + Drizzle ORM
- Socket.IO (chat)
- JWT auth + bcrypt password hashing
- Zod request validation

## API

| Method | Path | Auth | Description |
| --- | --- | --- | --- |
| GET | `/health` | No | Health check; pings PostgreSQL and returns 200 or 503 |
| POST | `/auth/register` | No | Create an account and return a JWT |
| POST | `/auth/login` | No | Log in and return a JWT |
| | `/me`, `/username`, `/verification/*`, `/account/*` | Yes | Profile, settings, verification, data requests |
| | `/queue`, `/conversations/*`, `/calls/*` | Yes | Matching, chat, call invites |
| | `/groups/*`, `/stories/*`, `/moderation/*` | Yes | Groups, stories, moderation |

The full list is in `src/routes.ts`.

### Optional settings

| Variable | Effect |
| --- | --- |
| `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | Voice calls. Without them calls answer 503. |
| `MODERATOR_EMAILS` | Comma-separated accounts that can open the moderation console. Register each account first. |
| `GROUP_IMAGES_ENABLED` | `true` releases image sharing in adult groups. Off by default. |
| `VERIFICATION_URL`, `VERIFICATION_WEBHOOK_SECRET` | Verification provider handoff and signed callback. |

`npm test` runs the end-to-end checks against a running server (see `test/e2e.ts`).

### Register

```bash
curl -X POST https://YOUR-RAILWAY-DOMAIN/auth/register \
  -H 'Content-Type: application/json' \
  -d '{
    "displayName": "Test User",
    "email": "test@example.com",
    "password": "Password123",
    "dateOfBirth": "01/01/2000"
  }'
```

Success (`201`):

```json
{
  "success": true,
  "user": { "id": "...", "displayName": "Test User", "email": "test@example.com", "ageGroup": "18+", "isVerified": false },
  "token": "eyJ..."
}
```

Errors use `{ "success": false, "error": "..." }` with status `400` / `401` / `409` / `500`.

### Login

```bash
curl -X POST https://YOUR-RAILWAY-DOMAIN/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"test@example.com","password":"Password123"}'
```

## Local development

```bash
npm install
cp .env.example .env   # fill in DATABASE_URL, JWT_SECRET, CORS_ORIGIN
npm run dev            # http://localhost:3000
```

The server creates the tables automatically on startup (`runMigrations()` in `src/index.ts`).
`src/db/migrate.ts` is the source of truth for the schema.

## Deploy to Railway (step by step)

1. Push this repository to GitHub (`main` branch).
2. In Railway: **New Project** → **Deploy from GitHub repo** → choose `Friendly-backend`.
   (Or use the CLI: `npm i -g @railway/cli && railway login && railway link && railway up`.)
3. Add PostgreSQL: in the project click **+ New** → **Database** → **Add PostgreSQL**.
   In the backend service's **Variables**, add a reference:
   `DATABASE_URL = ${{Postgres.DATABASE_URL}}`
   Use the exact service name if you rename the Postgres plugin (Railway references look like `${{ServiceName.VARIABLE}}`).
4. Add the remaining variables to the backend service:

   | Variable | Value |
   | --- | --- |
   | `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` |
   | `JWT_SECRET` | output of `openssl rand -base64 48` |
   | `JWT_EXPIRES_IN` | `30d` |
   | `BCRYPT_ROUNDS` | `10` |
   | `CORS_ORIGIN` | `https://YOUR-APP.vercel.app` (comma-separated for more origins) |
   | `NODE_ENV` | `production` |

   Do **not** set `PORT` manually. Railway injects `PORT`; the app binds `0.0.0.0:$PORT`.

5. Open the backend service → **Settings** → **Networking** → **Generate Domain**. Copy the public URL, for example:
   `https://friendly-backend-production.up.railway.app`
6. Railway builds with `npm run build` and starts with `npm start`; `railway.json` sets the health check to `/health`.
7. Verify the deployment:

   ```bash
   curl https://YOUR-RAILWAY-DOMAIN/health
   # -> {"status":"ok","service":"freendly-backend"}
   ```

   Then run the register/login curl examples above. The first boot creates the tables.

8. Wire the frontend on Vercel:
   - Vercel project → **Settings** → **Environment Variables** → add:
     `EXPO_PUBLIC_API_URL = https://YOUR-RAILWAY-DOMAIN` (no trailing slash)
   - Apply it to Production (and Preview/Development if needed).
   - **Redeploy** the Vercel project. Expo inlines `EXPO_PUBLIC_*` at build time, so a new deploy is required.
   - After redeploy, the login/sign-up form should hit Railway and the "Preview mode" notice disappears.

9. Update `CORS_ORIGIN` on Railway whenever you add a frontend domain. Put the Vercel production domain in it (and local Expo origins such as `http://localhost:8081,http://localhost:19006` if you test locally).

## Railway notes

- Use the internal `DATABASE_URL` reference (`${{Postgres.DATABASE_URL}}`) for the backend service. It avoids public networking and SSL. If you ever connect through a public URL that requires SSL, set `DATABASE_SSL=true`.
- Matchmaking uses PostgreSQL (`src/services/match.ts`): `POST /queue` joins or checks the queue, `DELETE /queue` leaves it.
- The schema changed from the earlier prototype (`users.username` is now `display_name`/`email`/`password_hash`/`date_of_birth`). If you had already created tables from the old prototype, drop the old tables once, or start with a fresh Railway Postgres database.
- `JWT_SECRET` must be at least 16 characters; use 48 random bytes.
- `/health` pings PostgreSQL. A `503` means the backend cannot reach the database — check the `DATABASE_URL` reference and that the Postgres service is running.
- Fastify CORS and Socket.IO CORS both read `CORS_ORIGIN`. Add new frontend domains there.

## Security notes

- Passwords are hashed with bcrypt (`bcryptjs`), never stored in plain text.
- Emails are trimmed and lowercased; the unique constraint plus `23505` handling makes duplicate registration race-safe.
- Auth returns a signed JWT. Email verification, password reset, refresh tokens, and rate limiting are not implemented yet — add them before a public launch.
