import { CONNECTOR, loadProfileSelector, rejectCredential, type CredentialField } from './credential-profile';

export interface ConnectorCredentials {
  read(field: CredentialField): string;
}

export interface CredentialVault {
  forConnector(connector: typeof CONNECTOR): ConnectorCredentials;
}

/** Main-process only. No configuration discovery, singleton, or startup side effects. */
export function loadCredentialVault(profilePath: string): CredentialVault {
  const select = loadProfileSelector(profilePath);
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
