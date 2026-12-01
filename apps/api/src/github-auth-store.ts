export interface GitHubAuthRecord {
  id: string;
  tokenCiphertext: string;
  login: string;
  scopes: string[];
  createdAt: string;
  updatedAt: string;
}

export interface GitHubAuthPersistence {
  get(): Promise<GitHubAuthRecord | null>;
  save(record: GitHubAuthRecord): Promise<void>;
  clear(): Promise<void>;
}
