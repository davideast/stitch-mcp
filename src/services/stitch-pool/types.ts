export type AccountStrategy = 'least_used' | 'round_robin';

export interface AccountReference {
  id: string;
  envVar: string;
  legacy?: boolean;
}

export interface ResolvedAccount extends AccountReference {
  apiKey: string;
}

export interface PersistedAccountState {
  enabled?: boolean;
  disabledReason?: string;
  cooldownUntil?: number;
  usageCount?: number;
  lastUsedAt?: number;
  consecutiveFailures?: number;
}

export interface QuotaSnapshot {
  accountId?: string;
  source: 'stitch-web';
  used?: number;
  allocated?: number;
  imageProUsed?: number;
  imageProAllocated?: number;
  observedAt: number;
}

export interface PersistedPoolState {
  version: 1;
  strategy?: AccountStrategy;
  accounts: Record<string, PersistedAccountState>;
  affinity: Record<string, string>;
  quota?: QuotaSnapshot;
}

export interface AccountStatus {
  id: string;
  envVar: string;
  legacy: boolean;
  configured: boolean;
  enabled: boolean;
  cooldownUntil?: number;
  usageCount: number;
  lastUsedAt?: number;
  consecutiveFailures: number;
  disabledReason?: string;
}

export type StitchRequestExecutor = (
  account: ResolvedAccount,
  toolName: string,
  args: Record<string, unknown>,
) => Promise<unknown>;

export type Sleep = (milliseconds: number) => Promise<void>;
