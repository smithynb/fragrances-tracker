# 🌸 Fragrances Tracker

A web app to manage your fragrance collection and usage.

---

## Tech Stack

| Layer                     | Technology                        |
| ------------------------- | --------------------------------- |
| Framework                 | [Next.js](https://nextjs.org/)    |
| Database                  | [Convex](https://www.convex.dev/) |
| Runtime & Package Manager | [Bun](https://bun.sh/)            |
| Auth                      | [Convex Auth](https://labs.convex.dev/auth) |

---

## Prerequisites

Make sure you have the following installed before setting up the project:

- **[Bun](https://bun.sh/)** >= 1.0 — used as the package manager and runtime
- **Node.js** >= 20 — required by some Next.js internals

---

## Getting Started

**1. Clone the repository**

```bash
git clone https://github.com/your-username/fragrances-tracker.git
cd fragrances-tracker
```

**2. Install dependencies**

```bash
cd my-app
bun install
```

**3. Start the development server**

```bash
bun dev
```

Before using Google sign-in, configure Convex Auth for your deployment:

- `SITE_URL`
- `JWT_PRIVATE_KEY`
- `JWKS`
- `AUTH_GOOGLE_ID`
- `AUTH_GOOGLE_SECRET`

Then register your Google OAuth redirect URI as:

```text
https://<your-convex-deployment>.convex.site/api/auth/callback/google
```

Open [http://localhost:3000](http://localhost:3000) in your browser to view the app.

---

## MCP server

The app also runs an MCP server at `/api/mcp`, so Claude or another MCP client can read and log your fragrances. Add it as a custom connector with the URL from **Connections** in the app, then sign in and approve.

How it works:

- OAuth 2.1 with dynamic client registration and PKCE. The routes live in `src/app/api/oauth` and `src/app/oauth/authorize`.
- Access and refresh tokens are random strings. Convex stores only their SHA-256 hashes (`convex/oauth.ts`).
- Access tokens last 24 hours. Refresh tokens rotate on every use, and a retried refresh within 2 minutes still works instead of revoking the connection.
- Every MCP tool calls a function in `convex/mcp.ts`, which shares its validation with the web app.
- The Next.js server talks to Convex with a shared secret, so the token and MCP functions can't be called directly.

Tools: `list_fragrances`, `get_fragrance`, `add_fragrance`, `update_fragrance`, `delete_fragrance`, `log_fragrance_wear`, `update_fragrance_wear`, `delete_fragrance_wear`, `list_fragrance_wears`. Dates are ISO 8601 in and out.

---

## Deploying

The app is built for Vercel (Next.js) plus Convex, both on their free tiers.

1. In Vercel, set the Production Branch to `main` and give the project a stable domain.
2. Set the Build Command to `bun run build:vercel`. That runs `convex deploy` before `next build`, so Convex functions and schema ship with every deploy.
3. Set these Vercel environment variables for Production:
   - `CONVEX_DEPLOY_KEY`: a production deploy key from the Convex dashboard
   - `NEXT_PUBLIC_APP_URL`: the stable domain, for example `https://fragrances-tracker.vercel.app`
   - `MCP_SERVER_SECRET`: a long random string, for example from `openssl rand -base64 32`
4. Set `MCP_SERVER_SECRET` to the same value in the Convex production deployment's environment variables.
5. Use a separate Convex dev deployment (`bun run convex`) for local work so test data stays out of production.

---

## Tests

Vitest covers the code that exists currently in `my-app/`.

Run tests from inside `my-app/`:

```bash
bun run test
bun run test:run
```

The current suite includes:

- `convex/bottles.test.ts` for bottle CRUD, validation, ownership checks, and cascade delete behavior
- `convex/wearLogs.test.ts` for wear-log CRUD, validation, ownership checks, and aggregation
- `src/lib/bottle-collection-sort.test.ts` for collection sorting and filtering

The test harness is wired through `my-app/vitest.config.mts` and `my-app/convex/test.setup.ts`:

- Vitest runs in the `edge-runtime` environment
- Convex modules are loaded through `convex-test`
- rate-limiter test registration is set up in the shared test bootstrap

e2e / Playwright: WIP.

---

## Available Scripts

All scripts should be run from inside the `my-app/` directory.

| Script        | Description                           |
| ------------- | ------------------------------------- |
| `bun dev` | Starts the local development server |
| `bun run convex` | Starts the local Convex dev process |
| `bun run test` | Runs Vitest in watch mode |
| `bun run test:run` | Runs the Vitest suite once |
| `bun run build` | Creates an optimized production build |
| `bun run build:vercel` | Deploys Convex, then builds (Vercel build command) |
| `bun run start` | Runs the production build locally |
| `bun run lint` | Runs ESLint across the project |

---

## License

This project is licensed under the [MIT License](LICENSE).
