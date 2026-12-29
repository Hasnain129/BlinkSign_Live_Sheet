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
 * executing fixed twice-daily syncs (09:00 AM and 03:00 PM Asia/Karachi by default).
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

  const bodyObj = (req.body as Record<string, unknown> | undefined) ?? undefined;
  const resumeJobId =
    typeof req.query?.['jobId'] === 'string'
      ? req.query['jobId']
      : typeof bodyObj?.['jobId'] === 'string'
        ? String(bodyObj['jobId'])
        : undefined;
  const rawSlot =
    typeof req.query?.['slot'] === 'string'
      ? req.query['slot']
      : typeof bodyObj?.['slot'] === 'string'
        ? String(bodyObj['slot'])
        : undefined;
  const mode =
    typeof req.query?.['mode'] === 'string'
      ? req.query['mode'].trim().toLowerCase()
      : typeof bodyObj?.['mode'] === 'string'
        ? String(bodyObj['mode']).trim().toLowerCase()
        : undefined;

  const rawMaxWait =
    typeof req.query?.['maxWaitMs'] === 'string'
      ? req.query['maxWaitMs']
      : typeof bodyObj?.['maxWaitMs'] === 'string' || typeof bodyObj?.['maxWaitMs'] === 'number'
        ? String(bodyObj['maxWaitMs'])
        : undefined;
  const parsedMaxWait = rawMaxWait !== undefined ? Number.parseInt(rawMaxWait, 10) : NaN;
  const waitWindowMs = Number.isFinite(parsedMaxWait)
    ? Math.max(0, Math.min(parsedMaxWait, 48_000))
    : 48_000;

  try {
    if (isServerlessMode()) {
      // Stop polling well before Vercel maxDuration (60s) so the function always returns cleanly
      const result = await runBoundedCronSync({
        deadlineMs: Date.now() + waitWindowMs,
        resumeJobId,
        slot: rawSlot,
        resumeOnly: mode === 'resume',
      });
      res.status(200).json(result);
      return;
    }

    if (mode === 'resume') {
      res.status(200).json({
        ok: true,
        skipped: true,
        phase: 'idle',
        jobId: null,
        jobCode: null,
        jobStatus: 'NODE BACKGROUND POLLER ACTIVE',
        message: 'Node.js server automatically polls active jobs in the background.',
      });
      return;
    }

    const snapshot = await startBulkExportJob('external-cron', { slot: rawSlot });
    res.status(200).json({
      ok: true,
      reusedExistingJob: Boolean(snapshot.reusedExistingJob),
      jobId: snapshot.jobId,
      phase: snapshot.phase,
      nextScheduledSyncAt: snapshot.scheduler.nextScheduledSyncAt,
      scheduleLabel: snapshot.scheduler.scheduleLabel,
      timeZone: snapshot.scheduler.timeZone,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Scheduled sync failed to start.';
    const zohoCode =
      err && typeof err === 'object' && 'zohoCode' in err && typeof err.zohoCode === 'string'
        ? err.zohoCode
        : null;
    const isDefinitiveFailure = zohoCode === '1003';
    res.status(500).json({
      ok: false,
      fatal: isDefinitiveFailure,
      retryable: !isDefinitiveFailure,
      jobCode: zohoCode,
      error: message,
    });
  }
}
