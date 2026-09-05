export type ErrorKind = 'unauthorized' | 'rate_limited' | 'forbidden' | 'server' | 'other';

export interface ErrorClassification {
  kind: ErrorKind;
  status?: number;
  code?: string | number;
  message: string;
  retryAfterMs?: number;
}

export class StitchRequestError extends Error {
  readonly status?: number;
  readonly code?: string | number;
  readonly retryAfterMs?: number;
  readonly details?: string;

  constructor(input: {
    message: string;
    status?: number;
    code?: string | number;
    retryAfterMs?: number;
    details?: string;
  }) {
    super(input.message);
    this.name = 'StitchRequestError';
    this.status = input.status;
    this.code = input.code;
    this.retryAfterMs = input.retryAfterMs;
    this.details = input.details;
  }
}

export function classifyError(error: unknown): ErrorClassification {
  const record = error && typeof error === 'object' ? error as Record<string, unknown> : {};
  const status = readNumber(record.status) ??
    readNumber(record.statusCode) ??
    readNumber(record.httpStatus) ??
    readStatusFromMessage(error instanceof Error ? error.message : undefined);
  const code = readCode(record.code) ?? readCode(record.errorCode);
  const message = error instanceof Error
    ? error.message
    : typeof record.message === 'string'
      ? record.message
      : String(error);
  const normalized = `${String(code ?? '')} ${message}`.toUpperCase();
  const retryAfterMs = readNumber(record.retryAfterMs);

  if (
    status === 401 ||
    code === 16 ||
    normalized.includes('UNAUTHENTICATED') ||
    normalized.includes('INVALID_API_KEY')
  ) {
    return { kind: 'unauthorized', status, code, message, retryAfterMs };
  }
  if (
    status === 429 ||
    code === 8 ||
    normalized.includes('RESOURCE_EXHAUSTED') ||
    normalized.includes('TOO MANY REQUESTS') ||
    normalized.includes('QUOTA_EXCEEDED')
  ) {
    return { kind: 'rate_limited', status, code, message, retryAfterMs };
  }
  if (status === 403 || code === 7 || normalized.includes('PERMISSION_DENIED') || normalized.includes('FORBIDDEN')) {
    return { kind: 'forbidden', status, code, message, retryAfterMs };
  }
  if (
    (status !== undefined && status >= 500 && status <= 599) ||
    code === 13 ||
    code === 14 ||
    normalized.includes('INTERNAL') ||
    normalized.includes('UNAVAILABLE')
  ) {
    return { kind: 'server', status, code, message, retryAfterMs };
  }
  return { kind: 'other', status, code, message, retryAfterMs };
}

export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const timestamp = Date.parse(value);
  if (!Number.isNaN(timestamp)) return Math.max(0, timestamp - now);
  return undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readCode(value: unknown): string | number | undefined {
  return typeof value === 'string' || typeof value === 'number' ? value : undefined;
}

function readStatusFromMessage(message: string | undefined): number | undefined {
  if (!message) return undefined;
  const match = message.match(/\b(?:status|HTTP|error)\D{0,4}([45]\d{2})\b/i);
  return match?.[1] ? Number(match[1]) : undefined;
}
