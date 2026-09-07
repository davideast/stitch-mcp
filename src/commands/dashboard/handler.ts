import { randomUUID } from 'node:crypto';
import { AccountPool, createAccountPoolFromEnvironment } from '../../services/stitch-pool/account-pool.js';
import { renderDashboardPage } from './page.js';

export interface DashboardInput {
  port: number;
  host: string;
}

export interface DashboardResult {
  success: boolean;
  url?: string;
  error?: string;
}

export class DashboardHandler {
  constructor(private readonly createPool = createAccountPoolFromEnvironment) {}

  async execute(input: DashboardInput): Promise<DashboardResult> {
    const pool = await this.createPool();
    if (!pool) return { success: false, error: 'No Stitch API-key accounts configured' };
    if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65_535) {
      return { success: false, error: 'Dashboard port must be between 1 and 65535' };
    }

    try {
      const bridgeToken = randomUUID();
      const server = Bun.serve({
        hostname: input.host,
        port: input.port,
        fetch: async (request) => this.handleRequest(request, pool, bridgeToken),
      });
      const url = `http://${input.host}:${server.port}`;
      console.log(`Stitch dashboard running at ${url}`);
      console.log('Quota bridge: open Stitch, then paste the generated bridge script from the dashboard.');
      return { success: true, url };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  private async handleRequest(request: Request, pool: AccountPool, bridgeToken: string): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/' && request.method === 'GET') {
      return new Response(renderDashboardPage(pool.status().accounts, bridgeToken), {
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }
    if (url.pathname === '/api/status' && request.method === 'GET') {
      return this.json(pool.status());
    }
    if (url.pathname === '/api/bridge' && request.method === 'GET') {
      const accountId = url.searchParams.get('accountId');
      if (!accountId || !pool.status().accounts.some((account) => account.id === accountId)) {
        return this.json({ error: 'Unknown account' }, 400);
      }
      return new Response(makeBridgeScript(new URL('/api/quota', request.url).toString(), bridgeToken, accountId), {
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }
    if (url.pathname === '/api/quota' && request.method === 'OPTIONS') {
      return this.cors(new Response(null, { status: 204 }));
    }
    if (url.pathname === '/api/quota' && request.method === 'POST') {
      return this.receiveQuota(request, pool, bridgeToken);
    }
    return new Response('Not found', { status: 404 });
  }

  private async receiveQuota(request: Request, pool: AccountPool, bridgeToken: string): Promise<Response> {
    if (request.headers.get('Authorization') !== `Bearer ${bridgeToken}`) {
      return this.cors(this.json({ error: 'Unauthorized' }, 401));
    }
    const origin = request.headers.get('Origin');
    if (origin && origin !== 'https://stitch.withgoogle.com') {
      return this.cors(this.json({ error: 'Origin not allowed' }, 403));
    }
    const raw = await request.text();
    if (raw.length > 8_192) return this.cors(this.json({ error: 'Payload too large' }, 413));

    try {
      const body = JSON.parse(raw) as Record<string, unknown>;
      const accountId = typeof body.accountId === 'string' ? body.accountId : undefined;
      if (!accountId || !pool.status().accounts.some((account) => account.id === accountId)) {
        return this.cors(this.json({ error: 'Unknown account' }, 400));
      }
      await pool.updateQuota(accountId, {
        used: readQuotaNumber(body.used),
        allocated: readQuotaNumber(body.allocated),
        imageProUsed: readQuotaNumber(body.imageProUsed),
        imageProAllocated: readQuotaNumber(body.imageProAllocated),
        observedAt: Date.now(),
      });
      return this.cors(this.json({ ok: true, quota: pool.status().quota }));
    } catch {
      return this.cors(this.json({ error: 'Invalid quota payload' }, 400));
    }
  }

  private json(value: unknown, status = 200): Response {
    return new Response(JSON.stringify(value), {
      status,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }

  private cors(response: Response): Response {
    response.headers.set('Access-Control-Allow-Origin', 'https://stitch.withgoogle.com');
    response.headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    response.headers.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
    return response;
  }
}

function readQuotaNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function makeBridgeScript(targetUrl: string, bridgeToken: string, accountId: string): string {
  const encodedTarget = JSON.stringify(targetUrl);
  const encodedToken = JSON.stringify(bridgeToken);
  const encodedAccount = JSON.stringify(accountId);
  return `(() => {
  const target = ${encodedTarget};
  const bridgeToken = ${encodedToken};
  const accountId = ${encodedAccount};
  const send = () => {
    const requestId = String(Date.now());
    const at = window.WIZ_global_data && window.WIZ_global_data.SNlM0e;
    if (!at) {
      console.error('Stitch session token unavailable; reload Settings and try again.');
      return;
    }
    const rpc = '[[["N5xENe","[]",null,"' + requestId + '"]]]';
    fetch('/_/Nemo/data/batchexecute?rpcids=N5xENe&source-path=%2Fsettings', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: 'f.req=' + encodeURIComponent(rpc) + '&at=' + encodeURIComponent(at) + '&',
    }).then((response) => response.text()).then((raw) => {
      const start = raw.indexOf('[["wrb.fr"');
      const payload = start >= 0 ? raw.slice(start).split('\\n')[0] : '';
      if (!payload) throw new Error('Unexpected Stitch quota response.');
      const outer = JSON.parse(payload);
      const fields = JSON.parse(outer[0][2]);
      return fetch(target, {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + bridgeToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountId,
          used: fields[8] == null ? 0 : fields[8],
          allocated: fields[9],
          imageProUsed: fields[10] == null ? 0 : fields[10],
          imageProAllocated: fields[11],
        }),
      });
    }).then(() => console.log('Stitch quota sent to local dashboard.')).catch((error) => console.error('Stitch quota bridge failed:', error));
  };
  send();
  clearInterval(window.__stitchQuotaBridge);
  window.__stitchQuotaBridge = setInterval(send, 60000);
})();`;
}
