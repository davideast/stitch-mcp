import { StitchToolClient } from '@google/stitch-sdk';
import type { CommandDefinition } from '../../framework/CommandDefinition.js';
import { createAccountPoolFromEnvironment } from '../../services/stitch-pool/account-pool.js';

export const command: CommandDefinition<undefined, Record<string, never>> = {
  name: 'projects',
  description: 'List Stitch projects across configured accounts',
  action: async () => {
    try {
      const pool = await createAccountPoolFromEnvironment();
      if (pool) {
        const result = await pool.call('list_projects');
        await pool.flush();
        console.log(JSON.stringify(result, null, 2));
        return;
      }

      const client = new StitchToolClient();
      try {
        console.log(JSON.stringify(await client.callTool('list_projects', {}), null, 2));
      } finally {
        await client.close();
      }
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  },
};
