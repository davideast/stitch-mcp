import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountHealthTracker } from '../../../src/services/stitch-pool/account-health-tracker.js';
import { AccountSelector } from '../../../src/services/stitch-pool/account-selector.js';
import {
  AccountPool,
  aggregateProjectResults,
  extractProjectId,
} from '../../../src/services/stitch-pool/account-pool.js';
import { classifyError, parseRetryAfter } from '../../../src/services/stitch-pool/errors.js';
import { CredentialProvider } from '../../../src/services/stitch-pool/credential-provider.js';
import { fetchStitchTool, redactSecrets } from '../../../src/services/stitch-pool/transport.js';
import { ProjectAffinityStore } from '../../../src/services/stitch-pool/project-affinity-store.js';
import type { ResolvedAccount } from '../../../src/services/stitch-pool/types.js';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('CredentialProvider', () => {
  test('resolves env references without accepting plaintext keys', () => {
    const provider = new CredentialProvider({
      STITCH_ACCOUNTS: JSON.stringify([
        { id: 'personal', env: 'STITCH_KEY_PERSONAL' },
        { id: 'work', env: 'STITCH_KEY_WORK' },
      ]),
      STITCH_KEY_PERSONAL: 'test-key-personal',
      STITCH_KEY_WORK: 'test-key-work',
    });

    expect(provider.resolveAll().map(({ id, apiKey }) => ({ id, apiKey }))).toEqual([
      { id: 'personal', apiKey: 'test-key-personal' },
      { id: 'work', apiKey: 'test-key-work' },
    ]);
    expect(() => new CredentialProvider({ STITCH_ACCOUNTS: '[{"id":"x","apiKey":"inline-key"}]' })).toThrow(/plaintext/);
  });

  test('keeps legacy STITCH_API_KEY mode as one account', () => {
    const provider = new CredentialProvider({ STITCH_API_KEY: 'legacy-key' });
    expect(provider.isLegacy).toBe(true);
    expect(provider.resolvePrimary()).toMatchObject({ id: 'default', envVar: 'STITCH_API_KEY', apiKey: 'legacy-key' });
  });
});

describe('AccountSelector', () => {
  test('least_used selects the lowest usage account', () => {
    const selector = new AccountSelector('least_used');
    expect(selector.select([
      { id: 'a', usageCount: 3 },
      { id: 'b', usageCount: 1 },
    ]).id).toBe('b');
  });

  test('round_robin is opt-in and advances only when selection is needed', () => {
    const selector = new AccountSelector('round_robin');
    const candidates = [{ id: 'b', usageCount: 0 }, { id: 'a', usageCount: 0 }];
    expect([selector.select(candidates).id, selector.select(candidates).id, selector.select(candidates).id]).toEqual(['a', 'b', 'a']);
  });
});

describe('error and health policy', () => {
  test('classifies quota, auth, forbidden, and server failures', () => {
    expect(classifyError({ status: 429, message: 'quota' }).kind).toBe('rate_limited');
    expect(classifyError({ message: 'RESOURCE_EXHAUSTED' }).kind).toBe('rate_limited');
    expect(classifyError({ status: 401, message: 'no' }).kind).toBe('unauthorized');
    expect(classifyError({ status: 403, message: 'project permission denied' }).kind).toBe('forbidden');
    expect(classifyError({ status: 503, message: 'upstream' }).kind).toBe('server');
  });

  test('parses Retry-After seconds and HTTP dates', () => {
    expect(parseRetryAfter('2')).toBe(2_000);
    expect(parseRetryAfter('1970-01-01T00:00:03.000Z', 1_000)).toBe(2_000);
  });

  test('cooldown expires while unauthorized credentials stay disabled', () => {
    let now = 1_000;
    const tracker = new AccountHealthTracker(['a'], {}, { now: () => now, cooldownMs: 100 });
    tracker.recordFailure('a', 'rate_limited');
    expect(tracker.isAvailable('a')).toBe(false);
    now += 101;
    expect(tracker.isAvailable('a')).toBe(true);

    tracker.recordFailure('a', 'unauthorized');
    expect(tracker.isAvailable('a')).toBe(false);
    tracker.enable('a');
    expect(tracker.isAvailable('a')).toBe(true);
  });

  test('classifies JSON-RPC RESOURCE_EXHAUSTED and preserves Retry-After', async () => {
    const account: ResolvedAccount = { id: 'a', envVar: 'KEY_A', apiKey: 'test-key-a' };
    const fetchImpl = async () => new Response(JSON.stringify({
      jsonrpc: '2.0',
      error: { code: 'RESOURCE_EXHAUSTED', message: 'quota exhausted' },
    }), { status: 200, headers: { 'Retry-After': '3' } });
    await expect(fetchStitchTool({
      account,
      toolName: 'list_projects',
      args: {},
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })).rejects.toMatchObject({ retryAfterMs: 3_000 });
  });

  test('redacts credentials from captured payloads', () => {
    expect(redactSecrets({ apiKey: 'test-key-a', accessToken: 'test-token' }, ['test-key-a'])).toEqual({
      apiKey: '[REDACTED]',
      accessToken: '[REDACTED]',
    });
  });
});

describe('ProjectAffinityStore', () => {
  test('persists affinity and account state across store instances', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stitch-pool-'));
    temporaryDirectories.push(directory);
    const filePath = join(directory, 'state.json');
    const first = new ProjectAffinityStore({ filePath });
    await first.load();
    first.set('project-1', 'work');
    first.setAccountState('work', { enabled: false, disabledReason: 'unauthorized', usageCount: 4 });
    first.setQuota({
      accountId: 'work',
      source: 'stitch-web',
      used: 3,
      allocated: 400,
      imageProUsed: 1,
      imageProAllocated: 15,
      observedAt: 123,
    });
    await first.flush();

    const second = new ProjectAffinityStore({ filePath });
    await second.load();
    expect(second.get('project-1')).toBe('work');
    expect(second.getAccountState('work')).toMatchObject({ enabled: false, disabledReason: 'unauthorized', usageCount: 4 });
    expect(second.quota()).toMatchObject({ accountId: 'work', used: 3, allocated: 400, imageProAllocated: 15 });
  });
});

describe('AccountPool', () => {
  async function makePool(strategy: 'least_used' | 'round_robin' = 'least_used') {
    const directory = await mkdtemp(join(tmpdir(), 'stitch-pool-'));
    temporaryDirectories.push(directory);
    const provider = new CredentialProvider({
      STITCH_ACCOUNTS: 'a:KEY_A,b:KEY_B',
      KEY_A: 'test-key-a',
      KEY_B: 'test-key-b',
    });
    return AccountPool.create({
      provider,
      store: new ProjectAffinityStore({ filePath: join(directory, 'state.json') }),
      strategy,
      retryBaseMs: 0,
      maxServerRetries: 2,
      cooldownMs: 1_000,
      sleep: async () => undefined,
    });
  }

  test('aggregates and deduplicates projects while building affinity', async () => {
    const result = aggregateProjectResults([
      { structuredContent: { projects: [{ projectId: 'one' }, { projectId: 'two' }] } },
      { structuredContent: { projects: [{ projectId: 'two' }, { projectId: 'three' }] } },
    ]) as { structuredContent: { projects: Array<{ projectId: string }> } };
    expect(result.structuredContent.projects.map((project) => project.projectId)).toEqual(['one', 'two', 'three']);
    expect(extractProjectId({ name: 'projects/three' })).toBe('three');
  });

  test('aggregates list_projects from every healthy account and records ownership', async () => {
    const pool = await makePool();
    const result = await pool.call('list_projects', {}, async (account) => ({
      structuredContent: {
        projects: account.id === 'a'
          ? [{ projectId: 'one' }, { projectId: 'shared' }]
          : [{ projectId: 'shared' }, { projectId: 'two' }],
      },
    })) as { structuredContent: { projects: Array<{ projectId: string }> } };

    expect(result.structuredContent.projects.map((project) => project.projectId)).toEqual(['one', 'shared', 'two']);
    expect(pool.status().affinity).toEqual({ one: 'a', shared: 'a', two: 'b' });
  });

  test('pins known projects and fails over safe reads after quota errors', async () => {
    const pool = await makePool();
    const calls: string[] = [];
    const executor = async (account: ResolvedAccount, toolName: string, args: Record<string, unknown>) => {
      calls.push(`${account.id}:${toolName}:${String(args.projectId ?? '')}`);
      if (account.id === 'a' && args.projectId === 'new-project') {
        throw Object.assign(new Error('quota'), { status: 429 });
      }
      return { projectId: args.projectId ?? 'created' };
    };

    await pool.call('get_screen', { projectId: 'new-project' }, executor);
    await pool.call('get_screen', { projectId: 'new-project' }, executor);
    expect(calls).toEqual(['a:get_screen:new-project', 'b:get_screen:new-project', 'b:get_screen:new-project']);
  });

  test('disables an account after 401 and rotates safe reads', async () => {
    const pool = await makePool();
    const calls: string[] = [];
    const executor = async (account: ResolvedAccount) => {
      calls.push(account.id);
      if (account.id === 'a') throw Object.assign(new Error('unauthorized'), { status: 401 });
      return { ok: true };
    };

    await pool.call('get_screen', { projectId: 'auth-project' }, executor);
    expect(calls).toEqual(['a', 'b']);
    expect(pool.status().accounts.find((account) => account.id === 'a')?.enabled).toBe(false);
  });

  test('retries server failures on the same account before safe failover', async () => {
    const pool = await makePool();
    const calls: string[] = [];
    const executor = async (account: ResolvedAccount) => {
      calls.push(account.id);
      if (account.id === 'a') throw Object.assign(new Error('server'), { status: 503 });
      return { ok: true };
    };

    await pool.call('get_screen', { projectId: 'server-project' }, executor);
    expect(calls).toEqual(['a', 'a', 'a', 'b']);
  });

  test('does not move a mutation to another account after quota', async () => {
    const pool = await makePool();
    const calls: string[] = [];
    const executor = async (account: ResolvedAccount) => {
      calls.push(account.id);
      throw Object.assign(new Error('quota'), { status: 429 });
    };

    await expect(pool.call('create_project', { title: 'new' }, executor)).rejects.toThrow();
    expect(calls).toEqual(['a']);
  });


  test('does not disable an account for project-specific forbidden responses', async () => {
    const pool = await makePool();
    await expect(pool.call('get_screen', { projectId: 'forbidden-project' }, async () => {
      throw Object.assign(new Error('project permission denied'), { status: 403 });
    })).rejects.toThrow();
    expect(pool.status().accounts.find((account) => account.id === 'a')?.enabled).toBe(true);
  });
  test('serializes first access to a new project under concurrency', async () => {
    const pool = await makePool('round_robin');
    const calls: string[] = [];
    const executor = async (account: ResolvedAccount) => {
      calls.push(account.id);
      return { ok: true };
    };

    await Promise.all(Array.from({ length: 5 }, () => pool.call('get_screen', { projectId: 'concurrent' }, executor)));
    expect(new Set(calls).size).toBe(1);
    expect(pool.status().affinity.concurrent).toBe(calls[0]);
  });

  test('keeps legacy single-account behavior', async () => {
    const provider = new CredentialProvider({ STITCH_API_KEY: 'legacy-key' });
    const pool = await AccountPool.create({ provider, sleep: async () => undefined });
    const seen: string[] = [];
    await pool.call('list_projects', {}, async (account) => {
      seen.push(account.id);
      return { projects: [] };
    });
    expect(pool.isLegacy).toBe(true);
    expect(seen).toEqual(['default']);
  });
});
