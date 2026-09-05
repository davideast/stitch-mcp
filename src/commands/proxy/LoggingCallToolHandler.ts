import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { CaptureSpec } from '../../lib/log/capture/spec.js';
import type { AccountPool } from '../../services/stitch-pool/account-pool.js';
import { redactSecrets } from '../../services/stitch-pool/transport.js';

const DEFAULT_STITCH_MCP_URL = 'https://stitch.googleapis.com/mcp';

interface ForwardOptions {
  apiKey: string;
  url: string;
}

interface CallToolForwarder {
  call(name: string, args: Record<string, unknown>): Promise<unknown>;
  secrets?: string[];
}

interface CallToolRequest {
  params: {
    name: string;
    arguments?: Record<string, unknown>;
  };
}

interface RequestServer {
  setRequestHandler(schema: unknown, handler: (request: CallToolRequest) => Promise<unknown>): void;
  _requestHandlers?: Map<string, (request: CallToolRequest) => Promise<unknown>>;
}

/**
 * Replace the SDK proxy's tools/call handler with a capture-wrapped variant.
 * Must be called AFTER {@link StitchProxy.start} (which registers the original).
 */
export function installCallToolHandler(proxy: unknown, forwarder: CallToolForwarder, capture?: CaptureSpec): void {
  const server = getRequestServer(proxy);
  if (!server) throw new Error('cannot install call handler: proxy.server.server.setRequestHandler missing');

  const originalHandler = server._requestHandlers?.get('tools/call');
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const requestArgs = args ?? {};
    const secrets = forwarder.secrets ?? [];
    const safeArgs = redactSecrets(requestArgs, secrets) as Record<string, unknown>;
    const startedAt = new Date().toISOString();
    const t0 = Date.now();

    let result: unknown;
    try {
      // Keep SDK-owned virtual tools local; their implementation uses the SDK client.
      if (name === 'download_assets' && originalHandler) {
        result = await originalHandler(request);
      } else {
        result = await forwarder.call(name, requestArgs);
      }
    } catch (err) {
      const message = redactSecrets(err instanceof Error ? err.message : String(err), secrets) as string;
      result = { content: [{ type: 'text', text: `Error calling ${name}: ${message}` }], isError: true };
    }

    if (capture) {
      try {
        await capture.capture({
          tool: name,
          args: safeArgs,
          result: redactSecrets(result, secrets),
          duration_ms: Date.now() - t0,
          started_at: startedAt,
          finished_at: new Date().toISOString(),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // eslint-disable-next-line no-console
        console.error(`[stitch-mcp log] capture failed: ${message}`);
      }
    }
    return result;
  });
}

export function installLoggingCallToolHandler(
  proxy: unknown,
  capture: CaptureSpec,
  opts?: Partial<ForwardOptions> & { pool?: AccountPool },
): void {
  const apiKey = opts?.apiKey ?? process.env.STITCH_API_KEY;
  const url = opts?.url ?? process.env.STITCH_MCP_URL ?? DEFAULT_STITCH_MCP_URL;
  const pool = opts?.pool;
  if (pool) {
    installCallToolHandler(proxy, {
      call: (name, args) => pool.call(name, args),
    }, capture);
    return;
  }
  if (!apiKey) throw new Error('logging proxy requires STITCH_API_KEY');
  installCallToolHandler(proxy, {
    call: (name, args) => forwardToStitch({ apiKey, url }, name, args),
    secrets: [apiKey],
  }, capture);
}

/** Minimal JSON-RPC forwarder, mirroring the SDK's private forwardToStitch. */
async function forwardToStitch(opts: ForwardOptions, name: string, args: Record<string, unknown>): Promise<unknown> {
  const body = {
    jsonrpc: '2.0',
    method: 'tools/call',
    params: { name, arguments: args },
    id: Date.now(),
  };
  const res = await globalThis.fetch(opts.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-Goog-Api-Key': opts.apiKey,
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Stitch API error (${res.status}): ${await res.text()}`);
  const json = await res.json() as unknown;
  if (!json || typeof json !== 'object') return undefined;
  const envelope = json as { result?: unknown; error?: { message?: string } };
  if (envelope.error) throw new Error(`Stitch RPC error: ${envelope.error.message ?? 'unknown error'}`);
  return envelope.result;
}

function getRequestServer(proxy: unknown): RequestServer | undefined {
  if (!proxy || typeof proxy !== 'object') return undefined;
  const candidate = proxy as { server?: { server?: RequestServer } };
  const server = candidate.server?.server;
  return server && typeof server.setRequestHandler === 'function' ? server : undefined;
}
