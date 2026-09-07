import type { CommandDefinition } from '../../framework/CommandDefinition.js';
import { PoolCommandHandler } from './handler.js';

export const command: CommandDefinition<string, Record<string, never>> = {
  name: 'pool',
  description: 'Inspect or reset the Stitch account pool',
  arguments: '<action>',
  action: async (action) => {
    try {
      await new PoolCommandHandler().execute(action);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  },
};
