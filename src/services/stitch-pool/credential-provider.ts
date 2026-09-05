import type { AccountReference, ResolvedAccount } from './types.js';

const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ENV_VAR_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export class CredentialProvider {
  private readonly env: NodeJS.ProcessEnv;
  private readonly refs: AccountReference[];

  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.env = env;
    this.refs = parseAccountReferences(env.STITCH_ACCOUNTS);
    if (this.refs.length === 0 && env.STITCH_API_KEY) {
      this.refs.push({ id: 'default', envVar: 'STITCH_API_KEY', legacy: true });
    }
  }

  get references(): AccountReference[] {
    return this.refs.map((ref) => ({ ...ref }));
  }

  get isLegacy(): boolean {
    return this.refs.length === 1 && this.refs[0]?.legacy === true;
  }

  get hasConfiguration(): boolean {
    return this.refs.length > 0;
  }

  resolve(id: string): ResolvedAccount | undefined {
    const ref = this.refs.find((candidate) => candidate.id === id);
    const apiKey = ref ? this.env[ref.envVar]?.trim() : undefined;
    return ref && apiKey ? { ...ref, apiKey } : undefined;
  }

  resolveAll(): ResolvedAccount[] {
    return this.refs
      .map((ref) => this.resolve(ref.id))
      .filter((account): account is ResolvedAccount => account !== undefined);
  }

  resolvePrimary(): ResolvedAccount | undefined {
    return this.resolveAll()[0];
  }
}

export function parseAccountReferences(raw: string | undefined): AccountReference[] {
  if (!raw?.trim()) return [];

  const value = raw.trim();
  const parsed = value.startsWith('[') || value.startsWith('{') ? parseStructuredReferences(value) : parseCompactReferences(value);
  const seen = new Set<string>();

  return parsed.map((ref) => {
    if (!ACCOUNT_ID_PATTERN.test(ref.id)) {
      throw new Error(`Invalid Stitch account id: ${ref.id}`);
    }
    if (!ENV_VAR_PATTERN.test(ref.envVar)) {
      throw new Error(`Stitch account ${ref.id} must reference an environment variable`);
    }
    if (seen.has(ref.id)) {
      throw new Error(`Duplicate Stitch account id: ${ref.id}`);
    }
    seen.add(ref.id);
    return { id: ref.id, envVar: ref.envVar };
  });
}

function parseStructuredReferences(raw: string): AccountReference[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('STITCH_ACCOUNTS must be valid JSON or id:ENV_VAR pairs');
  }

  if (Array.isArray(parsed)) {
    return parsed.map((entry, index) => parseReferenceEntry(entry, `STITCH_ACCOUNTS[${index}]`));
  }

  if (parsed && typeof parsed === 'object') {
    const record = parsed as Record<string, unknown>;
    if (Array.isArray(record.accounts)) {
      return record.accounts.map((entry, index) => parseReferenceEntry(entry, `STITCH_ACCOUNTS.accounts[${index}]`));
    }
    return Object.entries(record).map(([id, envVar]) => {
      if (typeof envVar !== 'string') {
        throw new Error(`Stitch account ${id} must reference an environment variable`);
      }
      return { id, envVar };
    });
  }

  throw new Error('STITCH_ACCOUNTS must be a JSON array or object');
}

function parseReferenceEntry(entry: unknown, location: string): AccountReference {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`${location} must contain { id, env }`);
  }

  const record = entry as Record<string, unknown>;
  for (const [key, value] of Object.entries(record)) {
    if (!['id', 'env', 'envVar', 'keyEnv'].includes(key) || typeof value !== 'string') {
      throw new Error(`${location} accepts only id and environment-variable references, not plaintext secrets`);
    }
  }

  const id = typeof record.id === 'string' ? record.id : undefined;
  const envVar = [record.env, record.envVar, record.keyEnv].find((value): value is string => typeof value === 'string');
  if (!id || !envVar) {
    throw new Error(`${location} must contain id and env`);
  }
  return { id, envVar };
}

function parseCompactReferences(raw: string): AccountReference[] {
  return raw.split(',').filter(Boolean).map((entry) => {
    const separator = entry.indexOf('=') >= 0 ? '=' : ':';
    const [id, envVar] = entry.split(separator, 2).map((part) => part.trim());
    if (!id || !envVar) {
      throw new Error('STITCH_ACCOUNTS must use id:ENV_VAR pairs');
    }
    return { id, envVar };
  });
}
