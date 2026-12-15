import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';

export const CONNECTOR = 'okx';
export const FIELDS = Object.freeze(['apiKey', 'secretKey', 'passphrase'] as const);
export type CredentialField = (typeof FIELDS)[number];

const MESSAGES = Object.freeze({
  credential_config_version: 'Unsupported credential profile version.',
  credential_field_missing: 'Required credential field is missing.',
  credential_field_unknown: 'Unknown credential field.',
  credential_connector_unknown: 'Unknown credential connector.',
  credential_format: 'Invalid credential profile format.',
  credential_permission: 'Credential profile access denied.',
  credential_unavailable: 'Credential profile unavailable.',
});
type Code = keyof typeof MESSAGES;
const OKX_PATH = `$.connectors.${CONNECTOR}` as const;
type LogicalPath = '$' | '$.version' | '$.connectors' | typeof OKX_PATH | `${typeof OKX_PATH}.${CredentialField}`;

export function rejectCredential(code: Code, path: LogicalPath): never {
  const message = MESSAGES[code];
  const error = new Error(message);
  Object.defineProperties(error, {
    code: { value: code, enumerable: true },
    path: { value: path, enumerable: true },
    stack: { value: `Error: ${message}`, configurable: false, writable: false },
  });
  throw Object.freeze(error);
}

function objectAt(value: unknown, path: LogicalPath): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    rejectCredential('credential_format', path);
  }
  return value as Record<string, unknown>;
}

function required(object: Record<string, unknown>, key: string, path: LogicalPath): unknown {
  if (!Object.hasOwn(object, key)) rejectCredential('credential_field_missing', path);
  return object[key];
}

function readPlaceholderFile(path: string): string {
  // Only an explicit local JSON placeholder file, never a discovery or fallback path.
  if (typeof path !== 'string' || path.includes('://') || !/^[^.].*\.json$/u.test(basename(path))) {
    rejectCredential('credential_format', '$');
  }

  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) rejectCredential('credential_unavailable', '$');
      // Reject files with no read bits even when run by a privileged test process.
      if ((stat.mode & 0o444) === 0) rejectCredential('credential_permission', '$');
      return readFileSync(fd, 'utf8');
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    rejectCredential(
      code === 'EACCES' || code === 'EPERM' || code === 'credential_permission'
        ? 'credential_permission'
        : 'credential_unavailable',
      '$',
    );
  }
}

/** Internal profile selector for the main-process vault. Never returns a profile object. */
export function loadProfileSelector(path: string): (field: CredentialField) => string {
  // A plain Node process is used by the local tests; Electron callers must be main.
  const processType = (process as NodeJS.Process & { type?: string }).type;
  if (processType !== undefined && processType !== 'browser') {
    rejectCredential('credential_permission', '$');
  }

  const text = readPlaceholderFile(path);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    rejectCredential('credential_format', '$');
  }

  const profile = objectAt(parsed, '$');
  if (Object.keys(profile).some(key => key !== 'version' && key !== 'connectors')) {
    rejectCredential('credential_field_unknown', '$');
  }
  if (required(profile, 'version', '$.version') !== 1) {
    rejectCredential('credential_config_version', '$.version');
  }
  const connectors = objectAt(required(profile, 'connectors', '$.connectors'), '$.connectors');
  if (Object.keys(connectors).some(key => key !== CONNECTOR)) {
    rejectCredential('credential_connector_unknown', '$.connectors');
  }
  const okx = objectAt(required(connectors, CONNECTOR, OKX_PATH), OKX_PATH);
  if (Object.keys(okx).some(key => !isCredentialField(key))) {
    rejectCredential('credential_field_unknown', OKX_PATH);
  }

  const placeholders = new Map<CredentialField, string>();
  for (const field of FIELDS) {
    const fieldPath = `${OKX_PATH}.${field}` as const;
    const value = required(okx, field, fieldPath);
    if (typeof value !== 'string' || !/^SYNTHETIC_ONLY_[A-Za-z0-9_-]+$/u.test(value)) {
      rejectCredential('credential_format', fieldPath);
    }
    placeholders.set(field, value);
  }
  return (field) => {
    if (!isCredentialField(field)) rejectCredential('credential_field_unknown', OKX_PATH);
    return placeholders.get(field)!;
  };
}

function isCredentialField(field: unknown): field is CredentialField {
  return FIELDS.some(allowed => allowed === field);
}
