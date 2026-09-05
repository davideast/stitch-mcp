import type { CommandDefinition } from '../../framework/CommandDefinition.js';
import { AccountsCommandHandler } from './handler.js';

export const command: CommandDefinition<string, Record<string, never>> = {
  name: 'accounts',
  description: 'Manage Stitch API-key accounts',
  arguments: '<action> [id]',
  action: async (action, _options, command) => {
    const id = command.args[1];
    try {
      await new AccountsCommandHandler().execute(action, id);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  },
};
