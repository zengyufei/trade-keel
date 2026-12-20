import {
  CONNECTOR,
  loadProfileSelector,
  rejectCredential,
  type CredentialField,
  type CredentialSlot,
} from './credential-profile';

export interface ConnectorCredentials {
  read(field: CredentialField): string;
}

export interface CredentialVault {
  forConnector(connector: typeof CONNECTOR): ConnectorCredentials;
}

/**
 * Main-process only. No configuration discovery, singleton, or startup side effects.
 *
 * 凭证按**模式分槽**（契约 §2 L1）：`slot` 决定读 `connectors.okx.demo` 还是
 * `connectors.okx.live`；沙盘不引用凭证（`sandbox` 不是合法槽位，直接拒绝）。
 * 两个槽位互不回退，凭证值不落库、不进日志、不进证据产物。
 */
export function loadCredentialVault(profilePath: string, slot: CredentialSlot): CredentialVault {
  const select = loadProfileSelector(profilePath, slot);
  const connector: ConnectorCredentials = Object.freeze({
    __proto__: null,
    read: (field: CredentialField) => select(field),
  });
  return Object.freeze({
    __proto__: null,
    forConnector(id: typeof CONNECTOR) {
      if (id !== CONNECTOR) rejectCredential('credential_connector_unknown', '$.connectors');
      return connector;
    },
  });
}
