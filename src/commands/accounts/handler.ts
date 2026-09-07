import { type AccountPool, createAccountPoolFromEnvironment } from '../../services/stitch-pool/account-pool.js';

export class AccountsCommandHandler {
  constructor(private readonly createPool = createAccountPoolFromEnvironment) {}

  async execute(action: string | undefined, accountId?: string): Promise<void> {
    const pool = await this.createPool();
    if (!pool) throw new Error('No Stitch API-key accounts configured. Set STITCH_ACCOUNTS or STITCH_API_KEY.');

    switch (action) {
      case 'list':
        this.print(pool.status().accounts);
        return;
      case 'test':
        await this.testAccounts(pool);
        return;
      case 'enable': {
        const id = this.requireAccountId(accountId, pool, 'enable');
        await pool.enableAccount(id);
        this.print(pool.status().accounts.find((account) => account.id === id));
        return;
      }
      case 'disable': {
        const id = this.requireAccountId(accountId, pool, 'disable');
        await pool.disableAccount(id);
        this.print(pool.status().accounts.find((account) => account.id === id));
        return;
      }
      default:
        throw new Error('Usage: accounts list|test|enable <id>|disable <id>');
    }
  }

  private async testAccounts(pool: AccountPool): Promise<void> {
    const results: Array<Record<string, unknown>> = [];
    for (const account of pool.status().accounts) {
      try {
        await pool.testAccount(account.id);
        results.push({ id: account.id, ok: true });
      } catch (error) {
        results.push({
          id: account.id,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    await pool.flush();
    this.print(results);
  }

  private requireAccountId(accountId: string | undefined, pool: AccountPool, action: string): string {
    if (!accountId) throw new Error(`Usage: accounts ${action} <id>`);
    if (!pool.status().accounts.some((account) => account.id === accountId)) {
      throw new Error(`Unknown Stitch account: ${accountId}`);
    }
    return accountId;
  }

  private print(value: unknown): void {
    console.log(JSON.stringify(value, null, 2));
  }
}
