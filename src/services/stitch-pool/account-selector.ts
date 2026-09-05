import type { AccountStrategy } from './types.js';

export interface SelectableAccount {
  id: string;
  usageCount: number;
  lastUsedAt?: number;
}

export class AccountSelector {
  private strategy: AccountStrategy;
  private cursor = 0;

  constructor(strategy: AccountStrategy = 'least_used') {
    this.strategy = strategy;
  }

  setStrategy(strategy: AccountStrategy): void {
    this.strategy = strategy;
    this.cursor = 0;
  }

  getStrategy(): AccountStrategy {
    return this.strategy;
  }

  select(candidates: SelectableAccount[]): SelectableAccount {
    if (candidates.length === 0) throw new Error('No healthy Stitch accounts available');
    if (this.strategy === 'least_used') return this.selectLeastUsed(candidates);
    return this.selectRoundRobin(candidates);
  }

  private selectLeastUsed(candidates: SelectableAccount[]): SelectableAccount {
    const selected = [...candidates].sort((left, right) => {
      const usageDelta = left.usageCount - right.usageCount;
      if (usageDelta !== 0) return usageDelta;
      const leftLastUsed = left.lastUsedAt ?? 0;
      const rightLastUsed = right.lastUsedAt ?? 0;
      const timeDelta = leftLastUsed - rightLastUsed;
      return timeDelta !== 0 ? timeDelta : left.id.localeCompare(right.id);
    })[0];
    if (!selected) throw new Error('No healthy Stitch accounts available');
    return selected;
  }

  private selectRoundRobin(candidates: SelectableAccount[]): SelectableAccount {
    const ordered = [...candidates].sort((left, right) => left.id.localeCompare(right.id));
    const index = this.cursor % ordered.length;
    this.cursor = (this.cursor + 1) % ordered.length;
    const selected = ordered[index];
    if (!selected) throw new Error('No healthy Stitch accounts available');
    return selected;
  }
}
