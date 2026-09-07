import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { getStitchDir } from '../../platform/detector.js';
import type { AccountStrategy, PersistedAccountState, PersistedPoolState, QuotaSnapshot } from './types.js';

const EMPTY_STATE: PersistedPoolState = {
  version: 1,
  accounts: {},
  affinity: {},
};

export interface ProjectAffinityStoreOptions {
  filePath?: string;
}

export class ProjectAffinityStore {
  private state: PersistedPoolState = cloneState(EMPTY_STATE);
  private writeChain: Promise<void> = Promise.resolve();
  private dirty = false;

  constructor(private readonly options: ProjectAffinityStoreOptions = {}) {}

  get filePath(): string {
    return this.options.filePath ?? process.env.STITCH_POOL_STATE_FILE ?? join(getStitchDir(), 'account-pool.json');
  }

  async load(): Promise<void> {
    try {
      const content = await readFile(this.filePath, 'utf8');
      this.state = normalizeState(JSON.parse(content));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.state = cloneState(EMPTY_STATE);
    }
  }

  get(projectId: string): string | undefined {
    return this.state.affinity[projectId];
  }

  has(projectId: string): boolean {
    return this.state.affinity[projectId] !== undefined;
  }

  set(projectId: string, accountId: string): void {
    if (!projectId || !accountId) return;
    if (this.state.affinity[projectId] === accountId) return;
    this.state.affinity[projectId] = accountId;
    this.queueWrite();
  }

  delete(projectId: string): void {
    if (!(projectId in this.state.affinity)) return;
    delete this.state.affinity[projectId];
    this.queueWrite();
  }

  affinities(): Record<string, string> {
    return { ...this.state.affinity };
  }

  getAccountState(accountId: string): PersistedAccountState {
    return { ...(this.state.accounts[accountId] ?? {}) };
  }

  setAccountState(accountId: string, accountState: PersistedAccountState): void {
    this.state.accounts[accountId] = sanitizeAccountState(accountState);
    this.queueWrite();
  }

  setStrategy(strategy: AccountStrategy): void {
    if (this.state.strategy === strategy) return;
    this.state.strategy = strategy;
    this.queueWrite();
  }

  get strategy(): AccountStrategy | undefined {
    return this.state.strategy;
  }
  quota(): QuotaSnapshot | undefined {
    return this.state.quota ? { ...this.state.quota } : undefined;
  }

  setQuota(quota: QuotaSnapshot): void {
    this.state.quota = sanitizeQuota(quota);
    this.queueWrite();
  }

  snapshot(): PersistedPoolState {
    return cloneState(this.state);
  }

  async reset(): Promise<void> {
    this.state = cloneState(EMPTY_STATE);
    this.queueWrite();
    await this.flush();
  }

  async flush(): Promise<void> {
    await this.writeChain;
  }

  private queueWrite(): void {
    this.dirty = true;
    this.writeChain = this.writeChain
      .catch(() => undefined)
      .then(async () => {
        if (!this.dirty) return;
        this.dirty = false;
        await this.writeState();
      });
  }

  private async writeState(): Promise<void> {
    const path = this.filePath;
    const temporaryPath = `${path}.${process.pid}.tmp`;
    await mkdir(dirname(path), { recursive: true });
    await writeFile(temporaryPath, `${JSON.stringify(this.state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      await rename(temporaryPath, path);
    } catch {
      await writeFile(path, `${JSON.stringify(this.state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      await rm(temporaryPath, { force: true });
    }
  }
}

function cloneState(state: PersistedPoolState): PersistedPoolState {
  return {
    version: 1,
    strategy: state.strategy,
    accounts: Object.fromEntries(
      Object.entries(state.accounts).map(([id, accountState]) => [id, sanitizeAccountState(accountState)]),
    ),
    affinity: { ...state.affinity },
    quota: state.quota ? { ...state.quota } : undefined,
  };
}

function normalizeState(value: unknown): PersistedPoolState {
  if (!value || typeof value !== 'object') return cloneState(EMPTY_STATE);
  const record = value as Record<string, unknown>;
  const accounts: Record<string, PersistedAccountState> = {};
  if (record.accounts && typeof record.accounts === 'object') {
    for (const [id, accountState] of Object.entries(record.accounts as Record<string, unknown>)) {
      if (accountState && typeof accountState === 'object') {
        accounts[id] = sanitizeAccountState(accountState as PersistedAccountState);
      }
    }
  }

  const affinity: Record<string, string> = {};
  if (record.affinity && typeof record.affinity === 'object') {
    for (const [projectId, accountId] of Object.entries(record.affinity as Record<string, unknown>)) {
      if (typeof accountId === 'string' && accountId.length > 0) affinity[projectId] = accountId;
    }
  }

  const strategy = record.strategy === 'round_robin' || record.strategy === 'least_used' ? record.strategy : undefined;
  const quota = record.quota && typeof record.quota === 'object'
    ? sanitizeQuota(record.quota as QuotaSnapshot)
    : undefined;
  return { version: 1, strategy, accounts, affinity, quota };
}

function sanitizeAccountState(value: PersistedAccountState): PersistedAccountState {
  const sanitized: PersistedAccountState = {};
  if (typeof value.enabled === 'boolean') sanitized.enabled = value.enabled;
  if (typeof value.disabledReason === 'string') sanitized.disabledReason = value.disabledReason.slice(0, 120);
  if (typeof value.cooldownUntil === 'number' && Number.isFinite(value.cooldownUntil)) sanitized.cooldownUntil = value.cooldownUntil;
  if (typeof value.usageCount === 'number' && Number.isFinite(value.usageCount)) sanitized.usageCount = Math.max(0, Math.floor(value.usageCount));
  if (typeof value.lastUsedAt === 'number' && Number.isFinite(value.lastUsedAt)) sanitized.lastUsedAt = value.lastUsedAt;
  if (typeof value.consecutiveFailures === 'number' && Number.isFinite(value.consecutiveFailures)) {
    sanitized.consecutiveFailures = Math.max(0, Math.floor(value.consecutiveFailures));
  }
  return sanitized;
}

function sanitizeQuota(value: QuotaSnapshot): QuotaSnapshot {
  const snapshot: QuotaSnapshot = {
    source: 'stitch-web',
    observedAt: Number.isFinite(value.observedAt) ? value.observedAt : Date.now(),
  };
  if (typeof value.accountId === 'string' && value.accountId.length > 0) snapshot.accountId = value.accountId.slice(0, 64);
  if (typeof value.used === 'number' && Number.isFinite(value.used) && value.used >= 0) snapshot.used = value.used;
  if (typeof value.allocated === 'number' && Number.isFinite(value.allocated) && value.allocated >= 0) snapshot.allocated = value.allocated;
  if (typeof value.imageProUsed === 'number' && Number.isFinite(value.imageProUsed) && value.imageProUsed >= 0) snapshot.imageProUsed = value.imageProUsed;
  if (typeof value.imageProAllocated === 'number' && Number.isFinite(value.imageProAllocated) && value.imageProAllocated >= 0) {
    snapshot.imageProAllocated = value.imageProAllocated;
  }
  return snapshot;
}
