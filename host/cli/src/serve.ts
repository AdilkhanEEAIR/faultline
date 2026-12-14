// `faultline serve`: the dashboard server.
//
// One process holds the agent connection (LiveSession) and serves the built
// dashboard over HTTP plus a WebSocket that streams session events to the
// browser and accepts fault requests from it.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  LiveSession,
  RunError,
  TOOL_VERSION,
  campaignToHtml,
  summarize,
  toHtml,
  toJUnit,
  toJson,
  type Agent,
  type CampaignResult,
  type RunResult,
  type SystemMap,
} from '@faultline/core';

export interface ServeOptions {
  agent: Agent;
  system: SystemMap;
  mode: 'target' | 'simulator';
  httpPort: number;
  /** Directory with the built dashboard (host/dashboard/dist). */
  staticDir: string;
  /** A campaign result to show right away (from `faultline campaign`). */
  campaign: CampaignResult | null;
  open: boolean;
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function openBrowser(url: string): void {
  const [cmd, args] =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  spawn(cmd as string, args as string[], { stdio: 'ignore', detached: true }).on('error', () => undefined).unref();
}

/** Results of the faults injected from the dashboard, as a scenario run. */
function sessionRun(session: LiveSession): RunResult {
  const snap = session.snapshot();
  return {
    tool: 'faultline',
    version: TOOL_VERSION,
    started_at: new Date().toISOString(),
    duration_ms: 0,
    scenario: 'dashboard-session',
    system: snap.system,
    agent: snap.agent,
    target: snap.target,
    steps: snap.results,
    ...summarize(snap.results),
  };
}

export async function serve(opts: ServeOptions): Promise<void> {
  if (!existsSync(path.join(opts.staticDir, 'index.html'))) {
    throw new RunError('the dashboard is not built yet: run "npm run build" in the repository root');
  }

  const session = new LiveSession(opts.agent, opts.system, { mode: opts.mode });
  await session.start();
  if (opts.campaign !== null) {
    session.loadCampaign(opts.campaign);
  }

  const send = (res: http.ServerResponse, status: number, type: string, body: string | Buffer, download?: string): void => {
    res.writeHead(status, {
      'content-type': type,
      'cache-control': 'no-store',
      ...(download === undefined ? {} : { 'content-disposition': `attachment; filename="${download}"` }),
    });
    res.end(body);
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const campaign = session.snapshot().campaign;
    switch (url.pathname) {
      case '/api/snapshot':
        return send(res, 200, TYPES['.json'] as string, JSON.stringify(session.snapshot()));
      case '/api/report.html':
        return send(res, 200, TYPES['.html'] as string, toHtml(sessionRun(session)));
      case '/api/report.json':
        return send(res, 200, TYPES['.json'] as string, toJson(sessionRun(session)), 'faultline-session.json');
      case '/api/report.junit.xml':
        return send(res, 200, 'application/xml; charset=utf-8', toJUnit(sessionRun(session)), 'faultline-session.junit.xml');
      case '/api/campaign.html':
        return campaign === null
          ? send(res, 404, 'text/plain; charset=utf-8', 'no campaign has been run yet')
          : send(res, 200, TYPES['.html'] as string, campaignToHtml(campaign));
      case '/api/campaign.json':
        return campaign === null
          ? send(res, 404, 'text/plain; charset=utf-8', 'no campaign has been run yet')
          : send(res, 200, TYPES['.json'] as string, `${JSON.stringify(campaign, null, 2)}\n`, 'faultline-campaign.json');
      default:
    }

    // Static files of the built dashboard; unknown paths fall back to the app.
    const requested = path.normalize(path.join(opts.staticDir, decodeURIComponent(url.pathname)));
    const inside = requested.startsWith(path.resolve(opts.staticDir));
    const file = inside && existsSync(requested) && statSync(requested).isFile() ? requested : path.join(opts.staticDir, 'index.html');
    send(res, 200, TYPES[path.extname(file)] ?? 'application/octet-stream', readFileSync(file));
  });

  const wss = new WebSocketServer({ server, path: '/ws' });
  wss.on('connection', (socket: WebSocket) => {
    const push = (value: unknown): void => {
      if (socket.readyState === socket.OPEN) {
        socket.send(JSON.stringify(value));
      }
    };
    push({ type: 'snapshot', snapshot: session.snapshot() });
    const unsubscribe = session.subscribe(push);
    socket.on('close', unsubscribe);
    socket.on('message', (data) => {
      const fail = (err: unknown): void => push({ type: 'error', message: err instanceof Error ? err.message : String(err) });
      try {
        const msg = JSON.parse(String(data)) as { type?: string; fault?: unknown; hang_ms?: unknown };
        if (msg.type === 'inject') {
          session.inject(session.parseRequest(msg.fault)).catch(fail);
        } else if (msg.type === 'campaign') {
          const hangMs = typeof msg.hang_ms === 'number' && msg.hang_ms >= 0 && msg.hang_ms <= 5000 ? msg.hang_ms : 200;
          session.runCampaign(hangMs).catch(fail);
        }
      } catch (err) {
        fail(err);
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', (err) => reject(new RunError(`cannot listen on port ${opts.httpPort}: ${err.message}`)));
    // Loopback only: this page can kill processes on the target.
    server.listen(opts.httpPort, '127.0.0.1', resolve);
  });

  const url = `http://127.0.0.1:${opts.httpPort}/`;
  console.log(`FaultLine dashboard: ${url}${opts.mode === 'simulator' ? '  (SIMULATOR - development mode, no target, no real measurements)' : ''}`);
  console.log('Press Ctrl+C to stop.');
  if (opts.open) {
    openBrowser(url);
  }

  // Keep running until the agent connection is lost or the user interrupts.
  await new Promise<void>((_resolve, reject) => {
    opts.agent.waitFor((msg): msg is never => (void msg, false), 2 ** 31 - 1).catch((err: Error) => {
      if (!err.message.startsWith('timed out')) {
        reject(new RunError(err.message));
      }
    });
  });
}
