import { createAccountPoolFromEnvironment } from '../../services/stitch-pool/account-pool.js';

export class PoolCommandHandler {
  constructor(private readonly createPool = createAccountPoolFromEnvironment) {}

  async execute(action: string | undefined): Promise<void> {
    const pool = await this.createPool();
    if (!pool) throw new Error('No Stitch API-key accounts configured. Set STITCH_ACCOUNTS or STITCH_API_KEY.');

    if (action === 'status') {
      console.log(JSON.stringify(pool.status(), null, 2));
      return;
    }
    if (action === 'reset') {
      await pool.reset();
      console.log(JSON.stringify(pool.status(), null, 2));
      return;
    }
    throw new Error('Usage: pool status|reset');
  }
}
