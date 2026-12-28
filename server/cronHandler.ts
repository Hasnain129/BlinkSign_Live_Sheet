import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import {
  getPublicConfigStatus,
  isServerlessMode,
  runBoundedCronSync,
  startBulkExportJob,
} from './zohoClient.ts';

function verifyCronSecretHeader(authHeader: string | undefined): {
  ok: boolean;
  status?: number;
  error?: string;
} {
  const expectedSecret = (process.env['CRON_SECRET'] ?? '').trim();
  if (!expectedSecret) {
    return {
      ok: false,
      status: 503,
      error: 'Scheduled synchronization endpoint is disabled until CRON_SECRET is configured.',
    };
  }

  const header = typeof authHeader === 'string' ? authHeader : '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  const providedSecret = match ? match[1].trim() : '';
  if (!providedSecret) {
    return {
      ok: false,
      status: 401,
      error: 'Missing Authorization Bearer CRON_SECRET.',
    };
  }

  const expectedDigest = crypto.createHash('sha256').update(expectedSecret, 'utf8').digest();
  const providedDigest = crypto.createHash('sha256').update(providedSecret, 'utf8').digest();
  if (!crypto.timingSafeEqual(expectedDigest, providedDigest)) {
    return {
      ok: false,
      status: 403,
      error: 'Invalid CRON_SECRET.',
    };
  }

  return { ok: true };
}

/**
 * Shared handler for both Vercel Cron (GET) and external schedulers (POST / GET)
 * such as Google Cloud Scheduler, cron-job.org, or GitHub Actions every 90 minutes.
 */
export async function handleCronSyncRequest(req: Request, res: Response): Promise<void> {
  res.setHeader('Cache-Control', 'no-store, private');

  const authCheck = verifyCronSecretHeader(req.headers.authorization);
  if (!authCheck.ok) {
    res.status(authCheck.status ?? 401).json({ error: authCheck.error });
    return;
  }

  const status = getPublicConfigStatus();
  if (!status.configured) {
    res.status(400).json({
      error: `Zoho Analytics credentials are missing (${status.missingFields.join(', ')}).`,
    });
    return;
  }

  const resumeJobId =
    typeof req.query?.['jobId'] === 'string'
      ? req.query['jobId']
      : typeof (req.body as Record<string, unknown> | undefined)?.['jobId'] === 'string'
        ? String((req.body as Record<string, unknown>)['jobId'])
        : undefined;

  try {
    if (isServerlessMode()) {
      // Stop polling 12s before Vercel maxDuration (60s) so the function always returns cleanly
      const result = await runBoundedCronSync({
        deadlineMs: Date.now() + 48_000,
        resumeJobId,
      });
      res.status(200).json(result);
      return;
    }

    const snapshot = await startBulkExportJob('external-cron');
    res.status(200).json({
      ok: true,
      reusedExistingJob: Boolean(snapshot.reusedExistingJob),
      jobId: snapshot.jobId,
      phase: snapshot.phase,
      nextScheduledSyncAt: snapshot.scheduler.nextScheduledSyncAt,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Scheduled sync failed to start.';
    res.status(500).json({ ok: false, error: message });
  }
}
