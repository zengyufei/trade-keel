import os from 'node:os';
import path from 'node:path';

export const CONFIG_SEGMENTS = ['Library', 'Application Support', 'trade-keel-spike'];
export const REQUIRED_KEYS = ['SPIKE_CONFIG_MARKER', 'SPIKE_WS_PORT', 'SPIKE_WS_PROXY'] as const;

export function configDir(home = os.homedir()): string {
  return path.join(home, ...CONFIG_SEGMENTS);
}

/** Parse a tiny dotenv file. Only plain KEY=VALUE lines; no expansion, no export prefix. */
export function parseDotEnv(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const index = line.indexOf('=');
    if (index <= 0) continue;
    const key = line.slice(0, index).trim();
    let value = line.slice(index + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    if (/^[A-Z0-9_]+$/.test(key)) result[key] = value;
  }
  return result;
}

/** Replace local identifiers before anything reaches the renderer or evidence files. */
export function redact(text: string, home = os.homedir()): string {
  let output = text.split(home).join('<home>');
  const hostname = os.hostname();
  if (hostname) output = output.split(hostname).join('<host>');
  const user = os.userInfo().username;
  if (user && user.length > 2) output = output.split(user).join('<user>');
  return output;
}

export function markerMatches(env: Record<string, string>, expected: string): boolean {
  const actual = env.SPIKE_CONFIG_MARKER;
  return typeof actual === 'string' && actual.length > 0 && actual === expected;
}

export function parsePort(raw: string | undefined): number | null {
  if (!raw) return null;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 && value <= 65535 ? value : null;
}
