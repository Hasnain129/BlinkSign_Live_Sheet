export interface DailySyncSlot {
  slotId: '0900' | '1500';
  hour: number;
  minute: number;
  displayTime: string;
}

export const DEFAULT_SYNC_TIMEZONE = 'Asia/Karachi';

export const DAILY_SYNC_SLOTS: readonly DailySyncSlot[] = [
  { slotId: '0900', hour: 9, minute: 0, displayTime: '09:00 AM' },
  { slotId: '1500', hour: 15, minute: 0, displayTime: '03:00 PM' },
] as const;

export const SCHEDULE_LABEL = 'Twice Daily';
export const SCHEDULE_TIMES_LABEL = '09:00 AM & 03:00 PM';

export interface NextScheduledSyncInfo {
  iso: string;
  timestampMs: number;
  delayMs: number;
  slotId: DailySyncSlot['slotId'];
  displayTime: string;
  slotKey: string;
  timeZone: string;
}

interface LocalDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

export function getConfiguredSyncTimezone(): string {
  const raw = (process.env['SYNC_TIMEZONE'] ?? '').trim();
  if (raw && isValidTimeZone(raw)) {
    return raw;
  }
  return DEFAULT_SYNC_TIMEZONE;
}

function getLocalParts(utcMs: number, timeZone: string): LocalDateParts {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = formatter.formatToParts(new Date(utcMs));
  const map: Record<string, number> = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      map[part.type] = Number.parseInt(part.value, 10);
    }
  }
  return {
    year: map['year'] ?? 1970,
    month: map['month'] ?? 1,
    day: map['day'] ?? 1,
    hour: map['hour'] === 24 ? 0 : (map['hour'] ?? 0),
    minute: map['minute'] ?? 0,
    second: map['second'] ?? 0,
  };
}

/**
 * Converts a local calendar date/time in an IANA timezone to the exact UTC epoch ms.
 * Iterative offset adjustment handles fixed offsets (e.g. Asia/Karachi UTC+5), half-hour zones, and DST zones.
 */
function zonedTimeToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number {
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let candidate = targetAsUtc;

  for (let i = 0; i < 3; i++) {
    const observed = getLocalParts(candidate, timeZone);
    const observedAsUtc = Date.UTC(
      observed.year,
      observed.month - 1,
      observed.day,
      observed.hour,
      observed.minute,
      observed.second,
      0,
    );
    const diffMs = targetAsUtc - observedAsUtc;
    if (diffMs === 0) break;
    candidate += diffMs;
  }

  return candidate;
}

export function formatSlotKey(
  year: number,
  month: number,
  day: number,
  slotId: DailySyncSlot['slotId'],
): string {
  const mm = String(month).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  return `${year}-${mm}-${dd}_${slotId}`;
}

export function getSlotKeyForDate(
  utcMs: number,
  slotIdRaw?: string | null,
  timeZoneOverride?: string,
): string | null {
  const timeZone =
    timeZoneOverride && isValidTimeZone(timeZoneOverride)
      ? timeZoneOverride
      : getConfiguredSyncTimezone();
  const local = getLocalParts(utcMs, timeZone);

  const normalizedSlot = (slotIdRaw ?? '').replace(/[^0-9]/g, '');
  const explicitSlot = DAILY_SYNC_SLOTS.find((s) => s.slotId === normalizedSlot);
  if (explicitSlot) {
    return formatSlotKey(local.year, local.month, local.day, explicitSlot.slotId);
  }

  // Otherwise choose the closest slot within ±90 minutes of the local clock (supports Vercel Hobby hourly drift)
  const localMinutes = local.hour * 60 + local.minute;
  let bestSlot: DailySyncSlot | null = null;
  let bestDiff = Number.POSITIVE_INFINITY;
  for (const slot of DAILY_SYNC_SLOTS) {
    const slotMinutes = slot.hour * 60 + slot.minute;
    const diff = Math.abs(localMinutes - slotMinutes);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestSlot = slot;
    }
  }
  if (bestSlot && bestDiff <= 90) {
    return formatSlotKey(local.year, local.month, local.day, bestSlot.slotId);
  }
  return null;
}

/**
 * Computes the next strictly-future fixed daily sync instant (09:00 AM or 03:00 PM)
 * in the configured business timezone (default: Asia/Karachi).
 */
export function getNextScheduledSyncAt(
  nowMs: number = Date.now(),
  timeZoneOverride?: string,
): NextScheduledSyncInfo {
  const timeZone =
    timeZoneOverride && isValidTimeZone(timeZoneOverride)
      ? timeZoneOverride
      : getConfiguredSyncTimezone();
  const local = getLocalParts(nowMs, timeZone);

  // Evaluate today and tomorrow in local calendar dates (UTC noon arithmetic avoids DST day skips)
  for (let dayOffset = 0; dayOffset <= 2; dayOffset++) {
    const refDate = new Date(Date.UTC(local.year, local.month - 1, local.day + dayOffset, 12, 0, 0));
    const y = refDate.getUTCFullYear();
    const m = refDate.getUTCMonth() + 1;
    const d = refDate.getUTCDate();

    for (const slot of DAILY_SYNC_SLOTS) {
      const candidateMs = zonedTimeToUtcMs(y, m, d, slot.hour, slot.minute, timeZone);
      // Require strictly future by > 1 second so a completed job immediately targets the next slot
      if (candidateMs > nowMs + 1000) {
        return {
          iso: new Date(candidateMs).toISOString(),
          timestampMs: candidateMs,
          delayMs: candidateMs - nowMs,
          slotId: slot.slotId,
          displayTime: slot.displayTime,
          slotKey: formatSlotKey(y, m, d, slot.slotId),
          timeZone,
        };
      }
    }
  }

  // Unreachable fallback: 12 hours ahead
  const fallbackMs = nowMs + 12 * 60 * 60 * 1000;
  return {
    iso: new Date(fallbackMs).toISOString(),
    timestampMs: fallbackMs,
    delayMs: fallbackMs - nowMs,
    slotId: '0900',
    displayTime: '09:00 AM',
    slotKey: formatSlotKey(local.year, local.month, local.day, '0900'),
    timeZone,
  };
}
