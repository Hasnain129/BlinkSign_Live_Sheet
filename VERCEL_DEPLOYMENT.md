# Deploying Zoho Live Sheet to Vercel

This guide explains how to deploy **Zoho Live Sheet** from GitHub to Vercel while keeping all existing Zoho Analytics credentials, password protection, custom columns, comments, and Google Authentication intact.

---

## 1. Push Code to GitHub

1. Create a **private** repository on GitHub (e.g. `zoho-live-sheet`).
2. Confirm that `.env`, `.env.local`, and `data/latest-snapshot.json` are excluded by `.gitignore` (never commit secrets or local snapshots).
3. Push the project files to the `main` branch.

---

## 2. Import into Vercel

1. Go to [vercel.com/new](https://vercel.com/new) and import your GitHub repository.
2. Vercel detects `vercel.json` automatically:
   - **Framework Preset:** Vite
   - **Install Command:** `npm install`
   - **Build Command:** `npm run build`
   - **Output Directory:** `dist`
3. Before clicking **Deploy** (or right after, followed by a redeploy), add the Environment Variables below.

---

## 3. Configure Server-Side Environment Variables in Vercel

In **Vercel Project → Settings → Environment Variables** (enable for **Production** and **Preview** where needed):

| Variable | Required | Notes |
| --- | --- | --- |
| `APP_ACCESS_PASSWORD` | **Yes** | Shared password to unlock the app and authorize copying the Zoho refresh token. Required on Vercel because serverless instances do not keep interactive password claims. |
| `SESSION_SECRET` | Recommended | Random 32+ character secret used to sign stateless Bearer sessions and OAuth state cookies across serverless instances. |
| `CRON_SECRET` | **Yes** | Random 32+ character secret protecting `GET`/`POST /api/cron/sync`. |
| `APP_URL` | Recommended | Your production domain without a trailing slash (e.g., `https://zoho-live-sheet.vercel.app`). |
| `ZOHO_CLIENT_ID` | **Yes** | Zoho API Console Client ID. |
| `ZOHO_CLIENT_SECRET` | **Yes** | Zoho API Console Client Secret. |
| `ZOHO_REFRESH_TOKEN` | **Yes** | Permanent Zoho OAuth refresh token (`1000.xxxx...`) with `ZohoAnalytics.data.read`. |
| `ZOHO_ORG_ID` | **Yes** | `666337204` |
| `ZOHO_WORKSPACE_ID` | **Yes** | `1700113000001852001` |
| `ZOHO_VIEW_ID` | **Yes** | `1700113000087725444` |
| `ZOHO_DATA_CENTER` | **Yes** | `com` |

> **Security note:** None of these variables start with `VITE_`, so they are strictly server-side and never sent to browser JavaScript.

---

## 4. Update Authorized Domains / Redirect URIs

After your Vercel deployment URL is live (e.g., `https://your-app.vercel.app`):

1. **Zoho API Console → your Self/Server Client → Authorized Redirect URIs:**
   Add:
   ```text
   https://your-app.vercel.app/auth/callback
   ```
2. **Firebase Console → Authentication → Settings → Authorized domains:**
   Add:
   ```text
   your-app.vercel.app
   ```
   This keeps Google Sign-In working for Firestore custom columns and comments on your Vercel domain.

*(Your existing Firestore database `ai-studio-zoholivesheet-ad197add-5a5a-4e4f-9306-db12ee0ed35a`, rules, custom columns, comments, and authorized email invites are already tied to the existing Firebase web configuration in `firebase-applet-config.json` and remain completely untouched.)*

---

## 5. Exact 90-Minute Scheduled Sync Setup

Vercel Cron cannot express an exact 90-minute interval (`*/90` is invalid cron syntax, and Hobby plans only allow daily crons). To run synchronization reliably every **90 minutes** even when no browser is open, trigger `/api/cron/sync` with an external scheduler:

- **URL:** `https://your-app.vercel.app/api/cron/sync`
- **Method:** `POST` (or `GET`)
- **Header:** `Authorization: Bearer <YOUR_CRON_SECRET>`
- **Schedule:** Every **90 minutes**

Recommended schedulers:
- **Google Cloud Scheduler** (schedule: every 90 minutes, or `0 */3 * * *` + `30 1-23/3 * * *` for exact 90-minute UTC intervals)
- **cron-job.org** (free tier supports custom every-90-minute intervals with custom `Authorization` headers)
- **GitHub Actions** scheduled workflow calling `curl -X POST` with `${{ secrets.CRON_SECRET }}`

Example test command:
```bash
curl -X POST "https://your-app.vercel.app/api/cron/sync" \
  -H "Authorization: Bearer $CRON_SECRET"
```

### How Long Bulk Exports Are Handled
- The endpoint runs bounded polling inside Vercel's `maxDuration: 60` window (exiting cleanly after ~48 seconds).
- If Zoho returns `1004` (completed), the response includes `{ "ok": true, "phase": "completed", "rowCount": ... }`.
- If Zoho is still exporting when the 48-second window closes, the response includes `{ "ok": true, "phase": "polling", "jobId": "..." }` so your scheduler can optionally call `/api/cron/sync?jobId=<id>` to finish downloading.

---

## 6. Cross-Instance Firestore Snapshots & Distributed Lock Note

Your current Firebase project (`gen-lang-client-0459883385`) was provisioned as a **Google-hosted Starter Tier** project. Starter Tier projects do not allow server-side IAM / `firebase-admin` access from external deployments like Vercel.

Because of this:
- **Custom columns, comments, Google Sign-In, and authorized invites** continue working 100% identically via client-side Firebase SDK + existing `firestore.rules`.
- **Server-side Zoho snapshot caching & sync locking on Vercel** currently use per-instance memory and `/tmp` storage rather than server-side Firestore.
- **If you want cross-instance shared Zoho snapshots and distributed sync locks in Firestore on Vercel:** upgrade the project to a user-owned Google Cloud project (see [Starter Tier documentation](https://docs.cloud.google.com/docs/starter-tier) and [Google Cloud Console](https://console.cloud.google.com/welcome)), or connect a hosted KV store such as Upstash Redis.

---

## 7. Production Deployment Notes

- **Connected Repository:** `Hasnain129/BlinkSign_Live_Sheet` (`main` branch)
- **Dependency Alignment:** `package.json` and `package-lock.json` pin `esbuild` to `^0.28.0` (resolved `0.28.2`) for full compatibility with Vite 8, `@tailwindcss/vite`, `@vitejs/plugin-react`, and `tsx`.
- **Recommended Runtime:** Node.js `24.x` in Vercel Project Settings → General.
- **Deployment Trigger:** Updated `2026-12-28` to trigger a fresh Vercel production deployment.

