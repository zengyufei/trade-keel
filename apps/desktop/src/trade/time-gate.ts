export type TimeGateReason = 'time_window_blocked' | 'clock_unavailable' | null;

export interface TimeGateResult {
  readonly blocked: boolean;
  readonly reason: TimeGateReason;
  readonly unlock_at_beijing: string | null;
  readonly clock_status: 'available' | 'unavailable';
}

export const TIME_GATE_CONFIG_KEY = 'trade.time_gate.enabled';

export interface TimeGateConfigAudit {
  readonly actor: string;
  readonly evidence: string;
  readonly request_id: string;
}

const NEW_YORK = 'America/New_York';
const BEIJING = 'Asia/Shanghai';
const MINUTE = 60_000;

interface ZonedParts {
  readonly weekday: number;
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
}

function partsAt(date: Date, timeZone: string): ZonedParts {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.flatMap(part => {
    if (part.type === 'weekday') {
      return [['weekday', ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(part.value)]];
    }
    if (['year', 'month', 'day', 'hour', 'minute'].includes(part.type)) {
      return [[part.type, Number(part.value)]];
    }
    return [];
  })) as Partial<ZonedParts>;
  if (Object.values(values).some(value => !Number.isFinite(value))) throw new Error('timezone parts unavailable');
  return values as ZonedParts;
}

function isBlockedAt(date: Date): boolean {
  const ny = partsAt(date, NEW_YORK);
  const beijing = partsAt(date, BEIJING);
  if (beijing.weekday === 6 || beijing.weekday === 0) return true;

  const weekday = ny.weekday >= 1 && ny.weekday <= 5;
  if (!weekday) return false;
  const daylight = new Intl.DateTimeFormat('en-US', {
    timeZone: NEW_YORK,
    timeZoneName: 'short',
  }).format(date).includes('EDT');
  const minute = beijing.hour * 60 + beijing.minute;
  const shift = daylight ? -60 : 0;
  const windows: readonly (readonly [number, number])[] = [[285 + shift, 315 + shift], [360 + shift, 420 + shift]];
  return windows.some(([start, end]) => minute >= start && minute < end);
}

function formatBeijing(date: Date): string {
  const parts = partsAt(date, BEIJING);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${parts.year}-${pad(parts.month)}-${pad(parts.day)} ${pad(parts.hour)}:${pad(parts.minute)} +08:00`;
}

export function evaluateTimeGate(now: string): TimeGateResult {
  const timestamp = Date.parse(now);
  if (!Number.isFinite(timestamp) || !/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(now)) {
    return { blocked: true, reason: 'clock_unavailable', unlock_at_beijing: null, clock_status: 'unavailable' };
  }
  try {
    const date = new Date(timestamp);
    const blocked = isBlockedAt(date);
    if (!blocked) return { blocked: false, reason: null, unlock_at_beijing: null, clock_status: 'available' };
    const nextAllowed = new Date(Math.floor(timestamp / MINUTE) * MINUTE + MINUTE);
    for (let index = 0; index < 8 * 24 * 60; index += 1) {
      if (!isBlockedAt(nextAllowed)) {
        return {
          blocked: true,
          reason: 'time_window_blocked',
          unlock_at_beijing: formatBeijing(nextAllowed),
          clock_status: 'available',
        };
      }
      nextAllowed.setTime(nextAllowed.getTime() + MINUTE);
    }
  } catch {
    return { blocked: true, reason: 'clock_unavailable', unlock_at_beijing: null, clock_status: 'unavailable' };
  }
  return { blocked: true, reason: 'clock_unavailable', unlock_at_beijing: null, clock_status: 'unavailable' };
}

export function evaluateConfiguredTimeGate(now: string, enabled: boolean): TimeGateResult {
  if (!enabled) {
    const parsed = Date.parse(now);
    if (!Number.isFinite(parsed) || !/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(now)) {
      return { blocked: true, reason: 'clock_unavailable', unlock_at_beijing: null, clock_status: 'unavailable' };
    }
    try {
      partsAt(new Date(parsed), NEW_YORK);
      partsAt(new Date(parsed), BEIJING);
      return { blocked: false, reason: null, unlock_at_beijing: null, clock_status: 'available' };
    } catch {
      return { blocked: true, reason: 'clock_unavailable', unlock_at_beijing: null, clock_status: 'unavailable' };
    }
  }
  return evaluateTimeGate(now);
}
