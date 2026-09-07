import { AccountHealthTracker } from './account-health-tracker.js';
import { AccountSelector, type SelectableAccount } from './account-selector.js';
import { classifyError, type ErrorClassification } from './errors.js';
import { CredentialProvider } from './credential-provider.js';
import { ProjectAffinityStore } from './project-affinity-store.js';
import { fetchStitchTool, isSafeToMove } from './transport.js';
import type {
  AccountReference,
  AccountStatus,
  AccountStrategy,
  QuotaSnapshot,
  ResolvedAccount,
  Sleep,
  StitchRequestExecutor,
} from './types.js';
export interface AccountPoolOptions {
  provider?: CredentialProvider;
  store?: ProjectAffinityStore;
  strategy?: AccountStrategy;
  fetchImpl?: typeof fetch;
  url?: string;
  sleep?: Sleep;
  retryBaseMs?: number;
  maxServerRetries?: number;
  cooldownMs?: number;
  now?: () => number;
}

export interface AccountPoolStatus {
  configured: boolean;
  legacy: boolean;
  strategy: AccountStrategy;
  stateFile: string;
  affinity: Record<string, string>;
  accounts: AccountStatus[];
  quota?: QuotaSnapshot;
}
interface SuccessfulProjectResult {
  account: ResolvedAccount;
  result: unknown;
}

export class AccountPoolError extends Error {
  readonly code: string;
  readonly classification?: ErrorClassification;

  constructor(code: string, message: string, classification?: ErrorClassification) {
    super(message);
    this.name = 'AccountPoolError';
    this.code = code;
    this.classification = classification;
  }
}

export class AccountPool {
  private readonly provider: CredentialProvider;
  private readonly store: ProjectAffinityStore;
  private readonly health: AccountHealthTracker;
  private readonly selector: AccountSelector;
  private readonly fetchImpl?: typeof fetch;
  private readonly url?: string;
  private readonly sleep: Sleep;
  private readonly retryBaseMs: number;
  private readonly maxServerRetries: number;
  private readonly projectLocks = new Map<string, Promise<unknown>>();
  private readonly referencesById: Record<string, AccountReference>;

  private constructor(options: {
    provider: CredentialProvider;
    store: ProjectAffinityStore;
    health: AccountHealthTracker;
    selector: AccountSelector;
    fetchImpl?: typeof fetch;
    url?: string;
    sleep: Sleep;
    retryBaseMs: number;
    maxServerRetries: number;
  }) {
    this.provider = options.provider;
    this.store = options.store;
    this.health = options.health;
    this.selector = options.selector;
    this.fetchImpl = options.fetchImpl;
    this.url = options.url;
    this.sleep = options.sleep;
    this.retryBaseMs = options.retryBaseMs;
    this.maxServerRetries = options.maxServerRetries;
    this.referencesById = Object.fromEntries(this.provider.references.map((ref) => [ref.id, ref]));
  }

  static async create(options: AccountPoolOptions = {}): Promise<AccountPool> {
    const provider = options.provider ?? new CredentialProvider();
    const store = options.store ?? new ProjectAffinityStore();
    await store.load();
    const strategy = options.strategy ?? readConfiguredStrategy() ?? store.strategy ?? 'least_used';
    store.setStrategy(strategy);

    const health = new AccountHealthTracker(
      provider.references.map((ref) => ref.id),
      store.snapshot().accounts,
      {
        now: options.now,
        cooldownMs: options.cooldownMs,
        onChange: (accountId, state) => store.setAccountState(accountId, state),
      },
    );
    const selector = new AccountSelector(strategy);
    return new AccountPool({
      provider,
      store,
      health,
      selector,
      fetchImpl: options.fetchImpl,
      url: options.url,
      sleep: options.sleep ?? defaultSleep,
      retryBaseMs: options.retryBaseMs ?? 250,
      maxServerRetries: options.maxServerRetries ?? 2,
    });
  }

  get hasConfiguration(): boolean {
    return this.provider.hasConfiguration;
  }

  get isLegacy(): boolean {
    return this.provider.isLegacy;
  }

  get primaryCredential(): ResolvedAccount | undefined {
    return this.selectAvailable(new Set());
  }

  get primaryApiKey(): string | undefined {
    return this.primaryCredential?.apiKey;
  }

  get accountIds(): string[] {
    return this.provider.references.map((ref) => ref.id);
  }

  async call(
    toolName: string,
    args: Record<string, unknown> = {},
    executor: StitchRequestExecutor = this.defaultExecutor,
  ): Promise<unknown> {
    if (toolName === 'list_projects') return this.listProjects(executor);

    const projectId = extractProjectId(args);
    if (projectId) {
      return this.withProjectLock(projectId, () => this.callForProject(toolName, args, projectId, executor));
    }
    return this.callWithoutProject(toolName, args, executor);
  }

  async testAccount(accountId: string, executor: StitchRequestExecutor = this.defaultExecutor): Promise<unknown> {
    const account = this.provider.resolve(accountId);
    if (!account) throw new AccountPoolError('ACCOUNT_NOT_CONFIGURED', `Stitch account is not configured: ${accountId}`);
    return this.executeOnAccount(account, 'list_projects', {}, executor);
  }

  recordStartupAttempt(accountId: string): void {
    this.health.recordRequest(accountId);
  }

  recordStartupSuccess(accountId: string): void {
    this.health.recordSuccess(accountId);
  }

  recordStartupFailure(accountId: string, error: unknown): ErrorClassification {
    const classification = classifyError(error);
    this.health.recordFailure(accountId, classification.kind, classification.retryAfterMs);
    return classification;
  }

  startupCredential(excluded: Set<string>): ResolvedAccount | undefined {
    return this.selectAvailable(excluded);
  }

  async updateQuota(accountId: string, snapshot: Omit<QuotaSnapshot, 'accountId' | 'source'>): Promise<void> {
    this.ensureReference(accountId);
    this.store.setQuota({ ...snapshot, accountId, source: 'stitch-web' });
    await this.store.flush();
  }

  async enableAccount(accountId: string): Promise<void> {
    this.ensureReference(accountId);
    this.health.enable(accountId);
    await this.store.flush();
  }

  async disableAccount(accountId: string): Promise<void> {
    this.ensureReference(accountId);
    this.health.disable(accountId);
    await this.store.flush();
  }

  async reset(): Promise<void> {
    this.health.reset();
    await this.store.reset();
    this.selector.setStrategy(readConfiguredStrategy() ?? 'least_used');
    this.store.setStrategy(this.selector.getStrategy());
    await this.store.flush();
  }

  async flush(): Promise<void> {
    await this.store.flush();
  }

  status(): AccountPoolStatus {
    const accounts = this.provider.references.map((ref) => {
      const configured = this.provider.resolve(ref.id) !== undefined;
      return this.health.status(ref.id, ref.envVar, ref.legacy === true, configured);
    });
    const status: AccountPoolStatus = {
      configured: this.hasConfiguration,
      legacy: this.isLegacy,
      strategy: this.selector.getStrategy(),
      stateFile: this.store.filePath,
      affinity: this.store.affinities(),
      accounts,
    };
    const quota = this.store.quota();
    if (quota) status.quota = quota;
    return status;
  }

  private async callForProject(
    toolName: string,
    args: Record<string, unknown>,
    projectId: string,
    executor: StitchRequestExecutor,
  ): Promise<unknown> {
    const affinityAccountId = this.store.get(projectId);
    if (affinityAccountId) {
      const account = this.provider.resolve(affinityAccountId);
      if (!account || !this.health.isAvailable(affinityAccountId)) {
        throw new AccountPoolError('AFFINITY_ACCOUNT_UNAVAILABLE', `The account owning project ${projectId} is unavailable`);
      }
      try {
        return await this.executeOnAccount(account, toolName, args, executor);
      } catch (error) {
        throw this.toPoolError(error);
      }
    }

    return this.callWithFailover(toolName, args, projectId, isSafeToMove(toolName), executor);
  }

  private async callWithoutProject(
    toolName: string,
    args: Record<string, unknown>,
    executor: StitchRequestExecutor,
  ): Promise<unknown> {
    return this.callWithFailover(toolName, args, undefined, isSafeToMove(toolName), executor);
  }

  private async callWithFailover(
    toolName: string,
    args: Record<string, unknown>,
    projectId: string | undefined,
    allowFailover: boolean,
    executor: StitchRequestExecutor,
  ): Promise<unknown> {
    const excluded = new Set<string>();
    let lastError: unknown;

    while (true) {
      const account = this.selectAvailable(excluded);
      if (!account) {
        if (lastError) throw this.toPoolError(lastError);
        throw new AccountPoolError('NO_HEALTHY_ACCOUNTS', 'No healthy Stitch accounts available');
      }
      excluded.add(account.id);

      try {
        const result = await this.executeOnAccount(account, toolName, args, executor);
        if (projectId) this.store.set(projectId, account.id);
        return result;
      } catch (error) {
        lastError = error;
        const classification = classifyError(error);
        if (!allowFailover || !canFailover(classification)) throw this.toPoolError(error, classification);
      }
    }
  }

  private async listProjects(executor: StitchRequestExecutor): Promise<unknown> {
    const accounts = this.availableAccounts();
    if (accounts.length === 0) throw new AccountPoolError('NO_HEALTHY_ACCOUNTS', 'No healthy Stitch accounts available');

    const settled = await Promise.allSettled(
      accounts.map(async (account) => ({ account, result: await this.executeOnAccount(account, 'list_projects', {}, executor) })),
    );
    const successful: SuccessfulProjectResult[] = [];
    let lastError: unknown;
    for (const outcome of settled) {
      if (outcome.status === 'fulfilled') successful.push(outcome.value);
      else lastError = outcome.reason;
    }
    if (successful.length === 0) throw this.toPoolError(lastError ?? new Error('All Stitch accounts failed'));

    for (const entry of successful) {
      for (const project of extractProjects(entry.result)) {
        const projectId = extractProjectId(project, true);
        if (projectId && !this.store.has(projectId)) this.store.set(projectId, entry.account.id);
      }
    }
    return aggregateProjectResults(successful.map((entry) => entry.result));
  }

  private async executeOnAccount(
    account: ResolvedAccount,
    toolName: string,
    args: Record<string, unknown>,
    executor: StitchRequestExecutor,
  ): Promise<unknown> {
    let serverAttempt = 0;
    while (true) {
      this.health.recordRequest(account.id);
      try {
        const result = await executor(account, toolName, args);
        this.health.recordSuccess(account.id);
        return result;
      } catch (error) {
        const classification = classifyError(error);
        if (classification.kind === 'server' && serverAttempt < this.maxServerRetries) {
          const exponentialDelay = this.retryBaseMs * 2 ** serverAttempt;
          const delay = Math.max(exponentialDelay, classification.retryAfterMs ?? 0);
          serverAttempt += 1;
          await this.sleep(delay);
          continue;
        }
        this.health.recordFailure(account.id, classification.kind, classification.retryAfterMs);
        throw error;
      }
    }
  }

  private selectAvailable(excluded: Set<string>): ResolvedAccount | undefined {
    const accounts = this.availableAccounts(excluded);
    if (accounts.length === 0) return undefined;
    const candidates: SelectableAccount[] = accounts.map((account) => {
      const status = this.statusFor(account.id);
      return { id: account.id, usageCount: status.usageCount, lastUsedAt: status.lastUsedAt };
    });
    const selected = this.selector.select(candidates);
    return accounts.find((account) => account.id === selected.id);
  }

  private availableAccounts(excluded: Set<string> = new Set()): ResolvedAccount[] {
    return this.provider.resolveAll().filter((account) => !excluded.has(account.id) && this.health.isAvailable(account.id));
  }

  private statusFor(accountId: string): AccountStatus {
    const reference = this.referencesById[accountId];
    if (!reference) throw new AccountPoolError('UNKNOWN_ACCOUNT', `Unknown Stitch account: ${accountId}`);
    return this.health.status(accountId, reference.envVar, reference.legacy === true, this.provider.resolve(accountId) !== undefined);
  }

  private ensureReference(accountId: string): void {
    if (!this.referencesById[accountId]) throw new AccountPoolError('UNKNOWN_ACCOUNT', `Unknown Stitch account: ${accountId}`);
  }

  private async withProjectLock<T>(projectId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.projectLocks.get(projectId) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(operation);
    this.projectLocks.set(projectId, current);
    try {
      return await current;
    } finally {
      if (this.projectLocks.get(projectId) === current) this.projectLocks.delete(projectId);
    }
  }

  private readonly defaultExecutor: StitchRequestExecutor = async (account, toolName, args) => fetchStitchTool({
    account,
    toolName,
    args,
    url: this.url,
    fetchImpl: this.fetchImpl,
  });

  private toPoolError(error: unknown, classification = classifyError(error)): AccountPoolError {
    const message = classification.kind === 'other' ? 'Stitch request failed' : `Stitch request failed (${classification.kind})`;
    return new AccountPoolError(classification.kind.toUpperCase(), message, classification);
  }
}

export async function createAccountPoolFromEnvironment(options: AccountPoolOptions = {}): Promise<AccountPool | undefined> {
  const provider = options.provider ?? new CredentialProvider();
  if (!provider.hasConfiguration) return undefined;
  return AccountPool.create({ ...options, provider });
}

export function extractProjectId(value: unknown, includeGenericId = false): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const keys = includeGenericId ? ['projectId', 'project_id', 'project', 'id'] : ['projectId', 'project_id', 'project'];
  for (const key of keys) {
    const candidate = record[key];
    if (typeof candidate === 'string' && candidate.length > 0) return stripProjectPrefix(candidate);
  }
  const name = record.name;
  if (typeof name === 'string' && name.startsWith('projects/')) return stripProjectPrefix(name);
  return undefined;
}

export function aggregateProjectResults(results: unknown[]): unknown {
  const projects = deduplicateProjects(results.flatMap((result) => extractProjects(result)));
  const first = results[0];
  const location = first === undefined ? undefined : findProjectsPath(first);
  if (!location) return { projects };
  const clone = cloneJson(first);
  setPath(clone, location, projects);
  return clone;
}

export function extractProjects(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) {
    return value.filter((project): project is Record<string, unknown> => !!project && typeof project === 'object');
  }
  if (!value || typeof value !== 'object') return [];
  const record = value as Record<string, unknown>;
  if (Array.isArray(record.projects)) {
    return record.projects.filter((project): project is Record<string, unknown> => !!project && typeof project === 'object');
  }
  for (const child of Object.values(record)) {
    const nested = extractProjects(child);
    if (nested.length > 0) return nested;
  }
  return [];
}

function findProjectsPath(value: unknown, path: string[] = []): string[] | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  if (Array.isArray(record.projects)) return [...path, 'projects'];
  for (const [key, child] of Object.entries(record)) {
    const nested = findProjectsPath(child, [...path, key]);
    if (nested) return nested;
  }
  return undefined;
}

function deduplicateProjects(projects: Record<string, unknown>[]): Record<string, unknown>[] {
  const seen = new Set<string>();
  return projects.filter((project) => {
    const key = projectKey(project);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function projectKey(project: Record<string, unknown>): string {
  return extractProjectId(project, true) ?? String(project.id ?? project.name ?? JSON.stringify(project));
}

function setPath(value: unknown, path: string[], replacement: unknown): void {
  if (!value || typeof value !== 'object' || path.length === 0) return;
  let cursor = value as Record<string, unknown>;
  for (const segment of path.slice(0, -1)) {
    const next = cursor[segment];
    if (!next || typeof next !== 'object') return;
    cursor = next as Record<string, unknown>;
  }
  const lastSegment = path[path.length - 1];
  if (!lastSegment) return;
  cursor[lastSegment] = replacement;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function stripProjectPrefix(value: string): string {
  return value.startsWith('projects/') ? value.slice('projects/'.length) : value;
}

function canFailover(classification: ErrorClassification): boolean {
  return classification.kind === 'unauthorized' || classification.kind === 'rate_limited' || classification.kind === 'server';
}

function readConfiguredStrategy(): AccountStrategy | undefined {
  const value = process.env.STITCH_ACCOUNT_STRATEGY;
  if (value === undefined || value.trim() === '') return undefined;
  if (value === 'least_used' || value === 'round_robin') return value;
  throw new Error('STITCH_ACCOUNT_STRATEGY must be least_used or round_robin');
}

async function defaultSleep(milliseconds: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}
