import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Runtime } from './runtime.ts';
import { countUser, setCounting } from './core/count.ts';
import { buildState } from './core/dashboardState.ts';
import { LlmSettingsError } from './core/modelHub.ts';
import { nowIso, safeJsonParse } from './core/util.ts';

export interface AppHandle {
  server: http.Server;
  url: string;
  token: string;
  close(): Promise<void>;
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const MAX_BODY_BYTES = 256 * 1024;
// Sites hold model-written content on the dashboard's origin: no script may run there.
// Only the dashboard itself may frame one, for its preview.
const SITE_CSP = "default-src 'self'; script-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'self'";

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  res.end(text);
}

function sendText(res: http.ServerResponse, status: number, text: string): void {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  });
  res.end(text);
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const text = await readBody(req);
  if (!text.trim()) return {};
  const parsed = safeJsonParse<Record<string, unknown>>(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Body must be a JSON object.');
  }
  return parsed;
}

function serveStatic(res: http.ServerResponse, root: string, relative: string, csp?: string): void {
  const target = path.resolve(root, '.' + path.sep + relative);
  const resolvedRoot = path.resolve(root);
  if (target !== resolvedRoot && !target.startsWith(resolvedRoot + path.sep)) {
    sendText(res, 403, 'Forbidden');
    return;
  }
  let filePath = target;
  if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
    filePath = path.join(filePath, 'index.html');
  }
  if (!fs.existsSync(filePath)) {
    sendText(res, 404, 'Not found');
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  const body = fs.readFileSync(filePath);
  res.writeHead(200, {
    'content-type': CONTENT_TYPES[ext] ?? 'application/octet-stream',
    'content-length': body.length,
    'cache-control': ext === '.html' ? 'no-store' : 'public, max-age=300',
    'x-content-type-options': 'nosniff',
    ...(csp ? { 'content-security-policy': csp } : {}),
  });
  res.end(body);
}

function renderIndex(dashboardDir: string, token: string): string {
  const file = path.join(dashboardDir, 'index.html');
  if (!fs.existsSync(file)) {
    return '<!doctype html><meta charset="utf-8"><title>OpenPolsia</title><p>Dashboard assets are missing.</p>';
  }
  const html = fs.readFileSync(file, 'utf8');
  return html.replace('__CSRF_TOKEN__', token);
}

/**
 * The HTTP surface. Loopback only, same-origin only, CSRF token required for
 * every mutation, bounded bodies. No secret ever reaches this layer.
 */
export async function startApp(
  runtime: Runtime,
  options: { port?: number; host?: string } = {},
): Promise<AppHandle> {
  const host = options.host ?? runtime.config.server.host;
  const port = options.port ?? runtime.config.server.port;
  const token = randomUUID();
  const startedAt = Date.now();
  const dashboardDir = runtime.config.paths.dashboardDir;
  let boundPort = port;

  const server = http.createServer((req, res) => {
    void handle(req, res).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      sendJson(res, 500, { error: 'internal_error', message });
    });
  });

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://' + (req.headers.host ?? 'localhost'));
    const pathname = decodeURIComponent(url.pathname);

    // Defence in depth: the app is a loopback tool, not a network service.
    const hostHeader = req.headers.host ?? '';
    const allowedHosts = new Set([
      '127.0.0.1:' + boundPort,
      'localhost:' + boundPort,
      '[::1]:' + boundPort,
    ]);
    if (!allowedHosts.has(hostHeader) && !allowedHosts.has(hostHeader.replace(/\.$/, ''))) {
      sendText(res, 403, 'Host not allowed. Open the dashboard at http://127.0.0.1:' + boundPort);
      return;
    }

    if (MUTATING_METHODS.has(method)) {
      const provided = req.headers['x-csrf-token'];
      if (provided !== token) {
        sendJson(res, 403, { error: 'csrf', message: 'Missing or invalid CSRF token.' });
        return;
      }
      const origin = req.headers.origin;
      if (origin && !(origin.startsWith('http://') && allowedHosts.has(origin.slice('http://'.length)))) {
        sendJson(res, 403, { error: 'origin', message: 'Cross-origin requests are not allowed.' });
        return;
      }
    }

    if (pathname === '/' || pathname === '/index.html') {
      const html = renderIndex(dashboardDir, token);
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'content-security-policy':
          "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
      });
      res.end(html);
      return;
    }

    if (method === 'GET' && (pathname.startsWith('/assets/') || pathname.startsWith('/sites/'))) {
      if (pathname.startsWith('/sites/')) {
        const slug = pathname.slice('/sites/'.length).split('/')[0] ?? '';
        if (!/^[a-z0-9-]{1,64}$/.test(slug)) {
          sendText(res, 404, 'Not found');
          return;
        }
        serveStatic(res, path.join(runtime.config.paths.sitesDir, slug), pathname.slice('/sites/'.length).slice(slug.length) || 'index.html', SITE_CSP);
        return;
      }
      serveStatic(res, dashboardDir, pathname.slice('/assets/'.length));
      return;
    }

    // Providers send the browser back here after sign-in, so it sits outside /api/.
    const callbackMatch = pathname.match(/^\/oauth\/([a-z]+)\/callback$/);
    if (method === 'GET' && callbackMatch) {
      const id = callbackMatch[1] as 'google' | 'linkedin' | 'meta';
      try {
        const status = await runtime.integrations.complete(id, {
          code: url.searchParams.get('code') ?? undefined,
          state: url.searchParams.get('state') ?? undefined,
        });
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(
          '<!doctype html><meta charset="utf-8"><title>Connected</title>' +
            '<body style="font-family:system-ui;background:#0b0f14;color:#e8eef5;padding:40px">' +
            '<h1 style="font-size:20px">Connected ' +
            status.label +
            '</h1><p style="color:#8494a6">Account: ' +
            (status.account ?? 'connected').replace(/[<>&]/g, '') +
            '. You can close this tab and return to the OpenPolsia dashboard.</p>' +
            '<p><a style="color:#4d8dff" href="/#integrations">Open the dashboard</a></p>',
        );
        return;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
        res.end(
          '<!doctype html><meta charset="utf-8"><title>Connection failed</title>' +
            '<body style="font-family:system-ui;background:#0b0f14;color:#e8eef5;padding:40px">' +
            '<h1 style="font-size:20px">Connection failed</h1><p style="color:#f2626b">' +
            message.replace(/[<>&]/g, '') +
            '</p><p><a style="color:#4d8dff" href="/#integrations">Back to the dashboard</a></p>',
        );
        return;
      }
    }

    if (!pathname.startsWith('/api/')) {
      sendText(res, 404, 'Not found');
      return;
    }

    if (method === 'GET' && pathname === '/api/state') {
      sendJson(res, 200, buildState(runtime));
      return;
    }

    if (method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, {
        ok: true,
        now: nowIso(),
        uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
        model: runtime.provider.status(),
        watchdog: runtime.orchestrator.state(),
        db: runtime.config.paths.dbPath,
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/events') {
      const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit') ?? 100)));
      const after = url.searchParams.get('after');
      const company = runtime.store.active();
      const events = runtime.events.recent({
        companyId: company?.id ?? null,
        limit,
        afterId: after ? Number(after) : undefined,
      });
      sendJson(res, 200, { events });
      return;
    }

    // A draft the agents wrote, so it can be read in the dashboard. Plain file names only.
    if (method === 'GET' && pathname.startsWith('/api/content/')) {
      const name = pathname.slice('/api/content/'.length);
      const file = path.join(runtime.config.paths.contentDir, name);
      if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*\.md$/.test(name) || !fs.existsSync(file)) {
        sendJson(res, 404, { error: 'not_found', message: 'Draft not found.' });
        return;
      }
      sendJson(res, 200, { name, text: fs.readFileSync(file, 'utf8') });
      return;
    }

    if (method === 'GET' && pathname === '/api/logs') {
      const tail = Math.min(2000, Math.max(10, Number(url.searchParams.get('tail') ?? 200)));
      const file = path.join(
        runtime.config.paths.logsDir,
        'app-' + nowIso().slice(0, 10) + '.log',
      );
      if (!fs.existsSync(file)) {
        sendJson(res, 200, { lines: [] });
        return;
      }
      const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n').slice(-tail);
      sendJson(res, 200, { lines });
      return;
    }

    if (method === 'GET' && pathname === '/api/integrations') {
      sendJson(res, 200, { integrations: runtime.integrations.statuses() });
      return;
    }

    if (method === 'POST' && pathname === '/api/count') {
      setCounting(runtime.store, (await readJson(req)).on === true);
      countUser(runtime.store, runtime.models.describe().current.ready);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === 'GET' && pathname === '/api/llm') {
      sendJson(res, 200, runtime.models.describe());
      return;
    }

    if (method === 'POST' && (pathname === '/api/llm' || pathname === '/api/llm/models')) {
      const body = await readJson(req);
      try {
        if (pathname === '/api/llm/models') {
          sendJson(res, 200, { models: await runtime.models.listModels(body) });
          return;
        }
        runtime.models.configure(body);
        const { current } = runtime.models.describe();
        countUser(runtime.store, current.ready);
        runtime.events.emit({
          type: 'llm.switched',
          message: current.ready
            ? 'Agents now use ' + current.provider + ' (' + current.model + ').'
            : 'Agents now use the offline demo model.',
        });
        void runtime.orchestrator.tick();
        sendJson(res, 200, runtime.models.describe());
      } catch (error) {
        if (!(error instanceof LlmSettingsError)) throw error;
        sendJson(res, 400, { error: 'llm_invalid', message: error.message });
      }
      return;
    }

    const integrationAction = pathname.match(/^\/api\/integrations\/([a-z]+)\/(connect|complete|disconnect)$/);
    if (method === 'POST' && integrationAction) {
      const [, id, action] = integrationAction;
      const body = action === 'connect' ? {} : await readJson(req);
      try {
        if (action === 'connect') {
          const { url } = runtime.integrations.start(id as 'google' | 'linkedin' | 'meta');
          sendJson(res, 200, { url });
          return;
        }
        if (action === 'disconnect') {
          runtime.integrations.disconnect(id as 'google' | 'linkedin' | 'meta');
          sendJson(res, 200, { integrations: runtime.integrations.statuses() });
          return;
        }
        const status = await runtime.integrations.complete(id as 'google' | 'linkedin' | 'meta', {
          code: typeof body.code === 'string' ? body.code : undefined,
          state: typeof body.state === 'string' ? body.state : undefined,
          redirectUrl: typeof body.redirectUrl === 'string' ? body.redirectUrl : undefined,
        });
        sendJson(res, 200, { integration: status });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        sendJson(res, 400, { error: 'integration_failed', message });
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/company') {
      const body = await readJson(req);
      const idea = typeof body.idea === 'string' ? body.idea.trim() : '';
      if (idea.length < 10 || idea.length > 2000) {
        sendJson(res, 400, { error: 'invalid_idea', message: 'Idea must be 10-2000 characters.' });
        return;
      }
      const existing = runtime.store.active();
      if (existing) {
        sendJson(res, 409, {
          error: 'company_exists',
          message: 'A company is already active: ' + existing.name + '.',
          company: existing,
        });
        return;
      }
      const company = runtime.store.create({ idea, name: 'New Company', mission: idea.slice(0, 300) });
      runtime.events.emit({
        companyId: company.id,
        type: 'company.created',
        message: 'Company created from the operator idea: ' + company.name,
        data: { idea },
      });
      void runtime.orchestrator.tick();
      sendJson(res, 201, { company });
      return;
    }

    const approvalMatch = pathname.match(/^\/api\/approvals\/([a-z0-9_]+)\/(approve|reject)$/);
    if (method === 'POST' && approvalMatch) {
      const [, id, action] = approvalMatch;
      const body = await readJson(req);
      const note = typeof body.note === 'string' ? body.note.slice(0, 1000) : null;
      // Decisions are final: a repeat must not requeue or cancel the task again.
      const current = runtime.approvals.get(id);
      if (current && current.status !== 'pending') {
        sendJson(res, 409, { error: 'invalid_state', message: 'Approval is already ' + current.status + '.' });
        return;
      }
      const approval = runtime.approvals.decide(id, action === 'approve' ? 'approved' : 'rejected', note);
      if (!approval) {
        sendJson(res, 404, { error: 'not_found', message: 'Approval not found.' });
        return;
      }
      if (action === 'approve' && approval.task_id) {
        runtime.queue.requeueNow(approval.task_id, { resetAttempts: true });
        runtime.events.emit({
          companyId: approval.company_id,
          level: 'info',
          type: 'approval.approved',
          message: 'Operator approved "' + approval.title + '" (' + approval.cost_amount + ' ' + approval.cost_currency + ').',
          data: { approvalId: approval.id, taskId: approval.task_id, note },
        });
      } else if (action === 'reject' && approval.task_id) {
        runtime.queue.setStatus(approval.task_id, 'cancelled', { error: 'Spending rejected by operator' });
        runtime.events.emit({
          companyId: approval.company_id,
          level: 'warn',
          type: 'approval.rejected',
          message: 'Operator rejected "' + approval.title + '". Task cancelled; other work continues.',
          data: { approvalId: approval.id, taskId: approval.task_id, note },
        });
      }
      sendJson(res, 200, { approval });
      return;
    }

    const taskMatch = pathname.match(/^\/api\/tasks\/([a-z0-9_]+)\/(retry|pause|resume|run-now)$/);
    if (method === 'POST' && taskMatch) {
      const [, id, action] = taskMatch;
      const task = runtime.queue.get(id);
      if (!task) {
        sendJson(res, 404, { error: 'not_found', message: 'Task not found.' });
        return;
      }
      // A paused task can still have its earlier run finishing.
      if (action !== 'pause' && (task.status === 'running' || runtime.orchestrator.isRunning(id))) {
        sendJson(res, 409, { error: 'invalid_state', message: 'Task is already running.' });
        return;
      }
      if (action === 'pause') {
        if (!['queued', 'running', 'awaiting_approval'].includes(task.status)) {
          sendJson(res, 409, { error: 'invalid_state', message: 'Only queued or running tasks can be paused.' });
          return;
        }
        runtime.queue.setStatus(id, 'paused');
      } else {
        runtime.queue.requeueNow(id, { resetAttempts: true });
      }
      runtime.events.emit({
        companyId: task.company_id,
        type: 'task.operator',
        message: 'Operator set task "' + task.title + '" to ' + action + '.',
        data: { taskId: id, action },
      });
      void runtime.orchestrator.tick();
      sendJson(res, 200, { task: runtime.queue.get(id) });
      return;
    }

    if (method === 'POST' && pathname === '/api/tick') {
      await runtime.orchestrator.tick();
      sendJson(res, 200, { ok: true, state: runtime.orchestrator.state() });
      return;
    }

    sendJson(res, 404, { error: 'not_found', message: 'No route ' + method + ' ' + pathname });
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  boundPort = actualPort;
  runtime.config.server.port = actualPort;
  const url = 'http://' + host + ':' + actualPort;

  return {
    server,
    url,
    token,
    close(): Promise<void> {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
