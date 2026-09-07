import type { ErrorKind } from './errors.js';
import type { AccountStatus, PersistedAccountState } from './types.js';

interface MutableAccountState extends PersistedAccountState {
  enabled: boolean;
  usageCount: number;
  consecutiveFailures: number;
}

export interface AccountHealthTrackerOptions {
  now?: () => number;
  cooldownMs?: number;
  onChange?: (accountId: string, state: PersistedAccountState) => void;
}

export class AccountHealthTracker {
  private readonly states = new Map<string, MutableAccountState>();
  private readonly now: () => number;
  private readonly cooldownMs: number;
  private readonly onChange?: (accountId: string, state: PersistedAccountState) => void;

  constructor(accountIds: string[], persisted: Record<string, PersistedAccountState> = {}, options: AccountHealthTrackerOptions = {}) {
    this.now = options.now ?? Date.now;
    this.cooldownMs = options.cooldownMs ?? readCooldownFromEnvironment();
    this.onChange = options.onChange;
    for (const id of accountIds) {
      const saved = persisted[id] ?? {};
      this.states.set(id, {
        enabled: saved.enabled !== false,
        disabledReason: saved.disabledReason,
        cooldownUntil: saved.cooldownUntil,
        usageCount: saved.usageCount ?? 0,
        lastUsedAt: saved.lastUsedAt,
        consecutiveFailures: saved.consecutiveFailures ?? 0,
      });
    }
  }

  isAvailable(accountId: string, now = this.now()): boolean {
    const state = this.states.get(accountId);
    if (!state?.enabled) return false;
    return state.cooldownUntil === undefined || state.cooldownUntil <= now;
  }

  recordRequest(accountId: string): void {
    const state = this.require(accountId);
    state.usageCount += 1;
    state.lastUsedAt = this.now();
    this.persist(accountId);
  }

  recordSuccess(accountId: string): void {
    const state = this.require(accountId);
    state.consecutiveFailures = 0;
    if (state.cooldownUntil !== undefined && state.cooldownUntil <= this.now()) state.cooldownUntil = undefined;
    this.persist(accountId);
  }

  recordFailure(accountId: string, kind: ErrorKind, retryAfterMs?: number): void {
    const state = this.require(accountId);
    state.consecutiveFailures += 1;
    if (kind === 'unauthorized') {
      state.enabled = false;
      state.disabledReason = 'unauthorized';
      state.cooldownUntil = undefined;
    } else if (kind === 'rate_limited') {
      state.cooldownUntil = this.now() + Math.max(this.cooldownMs, retryAfterMs ?? 0);
    }
    this.persist(accountId);
  }

  enable(accountId: string): void {
    const state = this.require(accountId);
    state.enabled = true;
    state.disabledReason = undefined;
    state.cooldownUntil = undefined;
    state.consecutiveFailures = 0;
    this.persist(accountId);
  }

  disable(accountId: string, reason = 'manual'): void {
    const state = this.require(accountId);
    state.enabled = false;
    state.disabledReason = reason;
    state.cooldownUntil = undefined;
    this.persist(accountId);
  }

  reset(): void {
    for (const [id, state] of this.states) {
      state.enabled = true;
      state.disabledReason = undefined;
      state.cooldownUntil = undefined;
      state.usageCount = 0;
      state.lastUsedAt = undefined;
      state.consecutiveFailures = 0;
      this.persist(id);
    }
  }

  status(accountId: string, envVar: string, legacy: boolean, configured: boolean): AccountStatus {
    const state = this.require(accountId);
    const status: AccountStatus = {
      id: accountId,
      envVar,
      legacy,
      configured,
      enabled: state.enabled,
      usageCount: state.usageCount,
      consecutiveFailures: state.consecutiveFailures,
    };
    if (state.cooldownUntil !== undefined) status.cooldownUntil = state.cooldownUntil;
    if (state.lastUsedAt !== undefined) status.lastUsedAt = state.lastUsedAt;
    if (state.disabledReason !== undefined) status.disabledReason = state.disabledReason;
    return status;
  }

  snapshot(): Record<string, PersistedAccountState> {
    return Object.fromEntries([...this.states].map(([id, state]) => [id, { ...state }]));
  }

  private require(accountId: string): MutableAccountState {
    const state = this.states.get(accountId);
    if (!state) throw new Error(`Unknown Stitch account: ${accountId}`);
    return state;
  }

  private persist(accountId: string): void {
    const state = this.require(accountId);
    this.onChange?.(accountId, {
      enabled: state.enabled,
      disabledReason: state.disabledReason,
      cooldownUntil: state.cooldownUntil,
      usageCount: state.usageCount,
      lastUsedAt: state.lastUsedAt,
      consecutiveFailures: state.consecutiveFailures,
    });
  }
}

function readCooldownFromEnvironment(): number {
  const configured = Number(process.env.STITCH_ACCOUNT_COOLDOWN_MS);
  return Number.isFinite(configured) && configured >= 0 ? configured : 30_000;
}
