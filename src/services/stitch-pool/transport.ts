import { classifyError, parseRetryAfter, StitchRequestError } from './errors.js';
import type { ResolvedAccount } from './types.js';

const DEFAULT_STITCH_URL = 'https://stitch.googleapis.com/mcp';
let requestSequence = 0;

export interface StitchTransportOptions {
  account: ResolvedAccount;
  toolName: string;
  args: Record<string, unknown>;
  url?: string;
  fetchImpl?: typeof fetch;
}

export async function fetchStitchTool(options: StitchTransportOptions): Promise<unknown> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const url = options.url ?? process.env.STITCH_MCP_URL ?? process.env.STITCH_HOST ?? DEFAULT_STITCH_URL;
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'X-Goog-Api-Key': options.account.apiKey,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { name: options.toolName, arguments: options.args },
      id: `${Date.now()}-${requestSequence++}`,
    }),
  });

  const body = await readBody(response);
  const errorPayload = extractRpcError(body);
  if (!response.ok || errorPayload) {
    const status = response.ok ? readErrorStatus(errorPayload) : response.status;
    const message = errorPayload?.message ?? readErrorMessage(body) ?? `Stitch API request failed with status ${response.status}`;
    throw new StitchRequestError({
      message,
      status,
      code: errorPayload?.code,
      retryAfterMs: getRetryAfter(response),
      details: typeof body === 'string' ? body : undefined,
    });
  }

  if (isRpcEnvelope(body) && Object.hasOwn(body, 'result')) return body.result;
  return body;
}

export function isSafeToMove(toolName: string): boolean {
  const normalized = toolName.toLowerCase();
  return (
    normalized === 'list_projects' ||
    normalized.startsWith('list_') ||
    normalized.startsWith('get_') ||
    normalized.startsWith('read_') ||
    normalized.startsWith('search_') ||
    normalized.startsWith('check_')
  );
}

export function redactSecrets(value: unknown, secrets: string[] = []): unknown {
  if (typeof value === 'string') {
    return secrets.reduce((result, secret) => (secret ? result.split(secret).join('[REDACTED]') : result), value);
  }
  if (Array.isArray(value)) return value.map((entry) => redactSecrets(entry, secrets));
  if (!value || typeof value !== 'object') return value;

  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (/(?:api.?key|token|authorization|secret|password)/i.test(key)) {
      result[key] = '[REDACTED]';
    } else {
      result[key] = redactSecrets(entry, secrets);
    }
  }
  return result;
}

async function readBody(response: Response): Promise<unknown> {
  if (typeof response.text === 'function') {
    const text = await response.text();
    if (!text.trim()) return {};
    try {
      return JSON.parse(text);
    } catch {
      const event = text.split('\n').find((line) => line.startsWith('data:'))?.slice(5).trim();
      if (event) {
        try {
          return JSON.parse(event);
        } catch {
          return text;
        }
      }
      return text;
    }
  }
  return response.json();
}

function extractRpcError(body: unknown): { code?: string | number; message?: string } | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const error = (body as Record<string, unknown>).error;
  if (!error || typeof error !== 'object') return undefined;
  const record = error as Record<string, unknown>;
  return {
    code: typeof record.code === 'string' || typeof record.code === 'number' ? record.code : undefined,
    message: typeof record.message === 'string' ? record.message : undefined,
  };
}

function isRpcEnvelope(body: unknown): body is { result?: unknown } {
  return !!body && typeof body === 'object' && ('result' in body || 'error' in body);
}

function readErrorStatus(error: { code?: string | number; message?: string } | undefined): number | undefined {
  if (typeof error?.code === 'number' && error.code >= 100 && error.code <= 599) return error.code;
  const classification = classifyError(error?.code === undefined ? error?.message : `${error.code}`);
  return classification.status;
}

function readErrorMessage(body: unknown): string | undefined {
  if (typeof body === 'string') return body.slice(0, 500);
  if (!body || typeof body !== 'object') return undefined;
  const message = (body as Record<string, unknown>).message;
  return typeof message === 'string' ? message : undefined;
}

function getRetryAfter(response: Response): number | undefined {
  return parseRetryAfter(response.headers?.get('Retry-After'));
}
