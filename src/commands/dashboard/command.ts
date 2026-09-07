import type { CommandDefinition } from '../../framework/CommandDefinition.js';
import { DashboardHandler } from './handler.js';

interface DashboardOptions {
  port: number;
  host: string;
}

export const command: CommandDefinition<undefined, DashboardOptions> = {
  name: 'dashboard',
  description: 'Run the local Stitch account and quota dashboard',
  options: [
    { flags: '--port <number>', description: 'Dashboard port', fn: (value) => Number.parseInt(value, 10), defaultValue: 4173 },
    { flags: '--host <host>', description: 'Bind host', defaultValue: '127.0.0.1' },
  ],
  action: async (_args, options) => {
    const result = await new DashboardHandler().execute(options);
    if (!result.success) {
      console.error(result.error);
      process.exitCode = 1;
    }
  },
};
