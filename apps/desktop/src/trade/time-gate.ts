export interface ScheduleFacts {
  readonly input_valid: boolean;
  readonly matches_restricted_period: boolean | null;
  readonly next_open_candidate_beijing: string | null;
}

const NEW_YORK = 'America/New_York';
const BEIJING = 'Asia/Shanghai';
const MINUTE = 60_000;
const ISO_INSTANT = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d)(?:\.(\d+))?)?(?:Z|([+-])(\d\d):(\d\d))$/;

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

function daysInMonth(year: number, month: number): number {
  if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

function parseInstant(value: string): number | null {
  const match = ISO_INSTANT.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  const offsetHour = match[9] === undefined ? 0 : Number(match[9]);
  const offsetMinute = match[10] === undefined ? 0 : Number(match[10]);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month) ||
      hour > 23 || minute > 59 || second > 59 || offsetHour > 23 || offsetMinute > 59) {
    return null;
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

export function calculateSchedule(now: string): ScheduleFacts {
  const timestamp = parseInstant(now);
  if (timestamp === null) {
    return { input_valid: false, matches_restricted_period: null, next_open_candidate_beijing: null };
  }
  try {
    const date = new Date(timestamp);
    const matchesRestrictedPeriod = isBlockedAt(date);
    if (!matchesRestrictedPeriod) {
      return { input_valid: true, matches_restricted_period: false, next_open_candidate_beijing: null };
    }
    const nextAllowed = new Date(Math.floor(timestamp / MINUTE) * MINUTE + MINUTE);
    for (let index = 0; index < 8 * 24 * 60; index += 1) {
      if (!isBlockedAt(nextAllowed)) {
        return {
          input_valid: true,
          matches_restricted_period: true,
          next_open_candidate_beijing: formatBeijing(nextAllowed),
        };
      }
      nextAllowed.setTime(nextAllowed.getTime() + MINUTE);
    }
  } catch {
    return { input_valid: false, matches_restricted_period: null, next_open_candidate_beijing: null };
  }
  return { input_valid: false, matches_restricted_period: null, next_open_candidate_beijing: null };
}
