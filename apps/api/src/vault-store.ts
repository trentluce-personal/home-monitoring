export interface VaultConfigRecord {
  salt: string;
  verifier: string;
  kdf: string;
  createdAt: string;
  updatedAt: string;
}

export interface StoredVaultEntry {
  id: string;
  secret: string;
  createdAt: string;
  updatedAt: string;
}

export interface VaultEntryUpdate {
  secret: string;
  updatedAt: string;
}

export interface VaultSecretUpdate {
  id: string;
  secret: string;
  updatedAt: string;
}

export interface VaultPersistence {
  config(): Promise<VaultConfigRecord | null>;
  saveConfig(config: VaultConfigRecord): Promise<void>;
  entries(): Promise<StoredVaultEntry[]>;
  entry(id: string): Promise<StoredVaultEntry | null>;
  createEntry(entry: StoredVaultEntry): Promise<void>;
  updateEntry(id: string, update: VaultEntryUpdate): Promise<StoredVaultEntry | null>;
  deleteEntry(id: string): Promise<boolean>;
  replaceSecrets(entries: VaultSecretUpdate[], config: VaultConfigRecord): Promise<void>;
}
