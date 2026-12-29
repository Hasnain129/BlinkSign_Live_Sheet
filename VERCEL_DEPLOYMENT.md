# Deploying Zoho Live Sheet to Vercel

This guide explains how to deploy **Zoho Live Sheet** from GitHub to Vercel while keeping all existing Zoho Analytics credentials, password protection, and shared server-backed comments intact.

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
| `CRON_SECRET` | **Yes** | Random 32+ character secret protecting `GET`/`POST /api/cron/sync` (automatically sent by Vercel Cron). |
| `SYNC_TIMEZONE` | Optional | Business timezone for fixed twice-daily syncs (default: `Asia/Karachi`, `UTC+5`). |
| `APP_URL` | Recommended | Your production domain without a trailing slash (e.g., `https://zoho-live-sheet.vercel.app`). |
| `ZOHO_CLIENT_ID` | **Yes** | Zoho API Console Client ID. |
| `ZOHO_CLIENT_SECRET` | **Yes** | Zoho API Console Client Secret. |
| `ZOHO_REFRESH_TOKEN` | **Yes** | Permanent Zoho OAuth refresh token (`1000.xxxx...`) with `ZohoAnalytics.data.read`. |
| `ZOHO_ORG_ID` | **Yes** | `666337204` |
| `ZOHO_WORKSPACE_ID` | **Yes** | `1700113000001852001` |
| `ZOHO_VIEW_ID` | **Yes** | `1700113000088101002` |
| `ZOHO_DATA_CENTER` | **Yes** | `com` |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | **Yes** | Complete service account JSON for Firebase project `blinksign-live-sheet` (`(default)` Firestore database). Never prefix with `VITE_`. |

> **Security note:** None of these variables start with `VITE_`, so they are strictly server-side and never sent to browser JavaScript.

---

## 4. Update Authorized Domains / Redirect URIs

After your Vercel deployment URL is live (e.g., `https://your-app.vercel.app`):

1. **Zoho API Console → your Self/Server Client → Authorized Redirect URIs:**
   Add:
   ```text
   https://your-app.vercel.app/auth/callback
   ```
2. **Firebase Console (`blinksign-live-sheet`) → Firestore Database → Rules:**
   Confirm the `(default)` Firestore database exists and publish locked-down default-deny rules (`allow read, write: if false;`) from `firestore.rules`. No Google Sign-In authorized domains are needed because all comment reads and writes run server-side through the Firebase Admin SDK behind your application password session.

---

## 5. Fixed Twice-Daily Scheduled Sync Setup (`09:00 AM` & `03:00 PM` `Asia/Karachi`)

Scheduled synchronization is powered exclusively by **GitHub Actions** (`.github/workflows/zoho-daily-sync.yml`) in `Hasnain129/BlinkSign_Live_Sheet`. Built-in Vercel cron triggers are disabled (`"crons": []` in `vercel.json`) to prevent duplicate Zoho Bulk Export jobs.

- **09:00 AM PKT (`04:00 UTC`):** `POST /api/cron/sync?slot=0900&maxWaitMs=15000`
- **03:00 PM PKT (`10:00 UTC`):** `POST /api/cron/sync?slot=1500&maxWaitMs=15000`
- **Automatic Continuation:** If Zoho is still processing, the workflow switches to `mode=resume` and polls the exact `activeJobId` every **30 seconds** (up to **30 minutes**) until completion — no open browser required and no duplicate export jobs created.
- **Concurrency & Deduplication:** GitHub Actions uses `concurrency.group: zoho-live-sheet-sync` (`cancel-in-progress: false`), and Firestore atomically tracks both `lastScheduledSlotKey` (`YYYY-MM-DD_0900` / `YYYY-MM-DD_1500`) and recent uncompleted `activeJobId`s.
- **Failure Safety:** Definitive Zoho failures (`1003`) or timeouts retain the previous successful dataset and fail the GitHub Actions run with a summary report.

### Required GitHub Actions Secrets
In **GitHub → `Hasnain129/BlinkSign_Live_Sheet` → Settings → Secrets and variables → Actions → New repository secret**:

| Secret | Value |
| --- | --- |
| `APP_URL` | `https://blinksign-live-sheet.vercel.app` (no trailing slash) |
| `CRON_SECRET` | The exact same value configured for `CRON_SECRET` in Vercel Production Environment Variables |

> All Firebase and Zoho credentials remain exclusively in Vercel Environment Variables. GitHub Actions never stores Zoho or Firebase secrets.

### Manual Testing (GitHub Actions)
Go to **Actions → Zoho Live Sheet Daily Sync → Run workflow** and choose:
- `resume` (default, safest): checks/resumes an existing pending `activeJobId` without creating a new export job.
- `slot-0900` / `slot-1500`: runs that daily slot respecting scheduled-slot deduplication (skips if that slot already executed today).

---

## 6. Independent Firestore Architecture (`blinksign-live-sheet`)

Comments persistence runs exclusively through the server-side Firebase Admin SDK connected to your dedicated Firebase project:

- **Project ID:** `blinksign-live-sheet` (strictly enforced at runtime — any other project ID is rejected)
- **Firestore Database ID:** `(default)`
- **Authentication:** Application password session (`requireAppAuth`), with zero client-side Firebase SDK or Google Sign-In
- **Security:** `firestore.rules` locks down all direct client access (`allow read, write: if false;`)
- **Zoho Snapshot Caching & Sync Locks:** Use `data/latest-snapshot.json` on Node.js and per-instance `/tmp` storage on Vercel serverless functions.

---

## 7. Production Deployment Notes

- **Connected Repository:** `Hasnain129/BlinkSign_Live_Sheet` (`main` branch)
- **Dependency Alignment:** `package.json` and `package-lock.json` pin `esbuild` to `^0.28.0` (resolved `0.28.2`) for full compatibility with Vite 8, `@tailwindcss/vite`, `@vitejs/plugin-react`, and `tsx`.
- **Recommended Runtime:** Node.js `24.x` in Vercel Project Settings → General.
- **Deployment Trigger:** Updated `2026-12-28` to trigger a fresh Vercel production deployment.

