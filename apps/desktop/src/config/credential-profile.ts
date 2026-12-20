import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';

export const CONNECTOR = 'okx';
export const FIELDS = Object.freeze(['apiKey', 'secretKey', 'passphrase'] as const);
export type CredentialField = (typeof FIELDS)[number];

/**
 * 凭证槽位（契约 §2 L1）：profile 按模式分槽，虚拟盘与实盘各一份。
 *
 * - `sandbox` **不引用任何凭证**，因此没有对应的槽位；
 * - 两个槽位**不得互相回退**：请求 `demo` 时只读 `demo` 槽，缺失即拒绝。
 */
export const CREDENTIAL_SLOTS = Object.freeze(['demo', 'live'] as const);
export type CredentialSlot = (typeof CREDENTIAL_SLOTS)[number];

/** 当前凭证 profile 的结构版本：分槽结构。 */
export const CREDENTIAL_PROFILE_VERSION = 2;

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
type LogicalPath =
  | '$'
  | '$.version'
  | '$.connectors'
  | typeof OKX_PATH
  | `${typeof OKX_PATH}.${CredentialSlot}`
  | `${typeof OKX_PATH}.${CredentialSlot}.${CredentialField}`;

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

function isCredentialSlot(value: unknown): value is CredentialSlot {
  return CREDENTIAL_SLOTS.some(slot => slot === value);
}

/** Internal profile selector for the main-process vault. Never returns a profile object. */
export function loadProfileSelector(
  path: string,
  slot: CredentialSlot,
): (field: CredentialField) => string {
  // A plain Node process is used by the local tests; Electron callers must be main.
  const processType = (process as NodeJS.Process & { type?: string }).type;
  if (processType !== undefined && processType !== 'browser') {
    rejectCredential('credential_permission', '$');
  }
  // 沙盘不引用任何凭证：非 demo / live 的槽位一律拒绝（不回退到另一槽）。
  if (!isCredentialSlot(slot)) {
    rejectCredential('credential_connector_unknown', '$.connectors');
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
  const version = required(profile, 'version', '$.version');
  if (version !== CREDENTIAL_PROFILE_VERSION) {
    // version 1 的扁平结构不绑定任何模式 → 在 demo / live 下一律拒绝使用（fail closed），
    // 需要用户显式迁移到 version 2 的分槽结构。
    rejectCredential('credential_config_version', '$.version');
  }
  const connectors = objectAt(required(profile, 'connectors', '$.connectors'), '$.connectors');
  if (Object.keys(connectors).some(key => key !== CONNECTOR)) {
    rejectCredential('credential_connector_unknown', '$.connectors');
  }
  const okx = objectAt(required(connectors, CONNECTOR, OKX_PATH), OKX_PATH);
  if (Object.keys(okx).some(key => !isCredentialSlot(key))) {
    rejectCredential('credential_field_unknown', OKX_PATH);
  }

  const slotPath = `${OKX_PATH}.${slot}` as const;
  // 只读请求槽位：缺失即拒绝，**不回退**到另一个槽位。
  const slotObject = objectAt(required(okx, slot, slotPath), slotPath);
  if (Object.keys(slotObject).some(key => !isCredentialField(key))) {
    rejectCredential('credential_field_unknown', slotPath);
  }

  const placeholders = new Map<CredentialField, string>();
  for (const field of FIELDS) {
    const fieldPath = `${slotPath}.${field}` as const;
    const value = required(slotObject, field, fieldPath);
    if (typeof value !== 'string' || !/^SYNTHETIC_ONLY_[A-Za-z0-9_-]+$/u.test(value)) {
      rejectCredential('credential_format', fieldPath);
    }
    placeholders.set(field, value);
  }
  return (field) => {
    if (!isCredentialField(field)) rejectCredential('credential_field_unknown', slotPath);
    return placeholders.get(field)!;
  };
}

function isCredentialField(field: unknown): field is CredentialField {
  return FIELDS.some(allowed => allowed === field);
}
