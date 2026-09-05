import { StitchProxy } from '@google/stitch-sdk';
import type { StitchProxy as StitchProxyType } from '@google/stitch-sdk';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createCaptureHandler, isLogEnabled } from '../../lib/log/factory.js';
import { type AccountPool, createAccountPoolFromEnvironment } from '../../services/stitch-pool/account-pool.js';
import { installCallToolHandler, installLoggingCallToolHandler } from './LoggingCallToolHandler.js';

interface ProxyCommandInput {
  port?: number;
  debug?: boolean;
}

interface ProxyCommandResult {
  success: boolean;
  data?: { status: string };
  error?: { code: string; message: string; recoverable: boolean };
}

interface ProxyServerLike {
  server?: {
    server?: {
      setRequestHandler?: unknown;
    };
  };
}

export class ProxyCommandHandler {
  private createProxy: (opts: { apiKey?: string }) => StitchProxyType;
  private createTransport: () => StdioServerTransport;
  private createPool: () => Promise<AccountPool | undefined>;

  constructor(deps?: {
    createProxy?: (opts: { apiKey?: string }) => StitchProxyType;
    createTransport?: () => StdioServerTransport;
    createPool?: () => Promise<AccountPool | undefined>;
  }) {
    this.createProxy = deps?.createProxy ?? ((opts) => new StitchProxy(opts));
    this.createTransport = deps?.createTransport ?? (() => new StdioServerTransport());
    this.createPool = deps?.createPool ?? (() => createAccountPoolFromEnvironment());
  }

  async execute(_input: ProxyCommandInput): Promise<ProxyCommandResult> {
    try {
      const pool = await this.createPool();
      const attemptedAccounts = new Set<string>();
      let startupCredential = pool?.primaryCredential;
      let serverRetries = 0;
      let activeProxy: StitchProxyType | undefined;
      let activeTransport: StdioServerTransport | undefined;

      while (!activeProxy || !activeTransport) {
        const apiKey = pool ? startupCredential?.apiKey : process.env.STITCH_API_KEY;
        if (pool && !startupCredential) throw new Error('No healthy Stitch accounts available');

        const proxy = this.createProxy({ apiKey });
        const transport = this.createTransport();
        if (startupCredential) {
          if (!pool) throw new Error('Missing account pool for credential');
          attemptedAccounts.add(startupCredential.id);
          pool.recordStartupAttempt(startupCredential.id);
        }

        try {
          await proxy.start(transport);
          if (startupCredential) pool!.recordStartupSuccess(startupCredential.id);
          activeProxy = proxy;
          activeTransport = transport;
        } catch (error) {
          if (!startupCredential || !pool) throw error;
          const classification = pool.recordStartupFailure(startupCredential.id, error);
          await proxy.close().catch(() => undefined);
          if (classification.kind === 'server' && serverRetries < 2) {
            await wait(250 * 2 ** serverRetries);
            serverRetries += 1;
            continue;
          }
          if (!isStartupFailover(classification.kind)) throw error;
          startupCredential = pool.startupCredential(attemptedAccounts);
          serverRetries = 0;
        }
      }

      if (!activeProxy || !activeTransport) throw new Error('Proxy failed to start');
      if (hasCallHandler(activeProxy)) {
        const capture = isLogEnabled() ? createCaptureHandler() : undefined;
        if (pool) {
          installCallToolHandler(activeProxy, pool, capture);
        } else if (capture) {
          installLoggingCallToolHandler(activeProxy, capture);
        }
      }

      await activeTransport.onclose;
      await pool?.flush();
      return { success: true, data: { status: 'running' } };
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : String(e);
      return { success: false, error: { code: 'PROXY_START_ERROR', message, recoverable: false } };
    }
  }
}

function isStartupFailover(kind: string): boolean {
  return kind === 'unauthorized' || kind === 'rate_limited' || kind === 'server';
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function hasCallHandler(proxy: unknown): boolean {
  if (!proxy || typeof proxy !== 'object') return false;
  const server = (proxy as ProxyServerLike).server?.server;
  return typeof server?.setRequestHandler === 'function';
}
