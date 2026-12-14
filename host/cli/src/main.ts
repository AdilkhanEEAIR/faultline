// faultline - command-line interface.
//
// Exit codes: 0 every budget met, 1 at least one budget violated, 2 tool error.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  AgentClient,
  ConfigError,
  DEFAULT_AGENT_PORT,
  PROTOCOL_VERSION,
  RunError,
  SimAgent,
  TOOL_VERSION,
  campaignToHtml,
  loopPeriodMs,
  parseScenario,
  parseSystemMap,
  runCampaign,
  runScenario,
  scenarioSystemPath,
  toHtml,
  toJUnit,
  toJson,
  type Agent,
  type CampaignResult,
  type RunResult,
  type Scenario,
  type SystemMap,
} from '@faultline/core';
import { serve } from './serve.ts';

const USAGE = `faultline ${TOOL_VERSION} - fault injection and recovery verification for QNX 8.0

Usage:
  faultline doctor --target <ip>                 check toolchain, target and agent
  faultline deploy --target <ip>                 build, copy and start demo system + agent
  faultline run <scenario.yaml> --target <ip>    run a scenario and write reports
  faultline campaign <system.yaml> --target <ip> fault every component in turn (blast radius)
  faultline serve --target <ip>                  start the web dashboard

Options:
  --target <ip>      address of the QNX target (or set FAULTLINE_TARGET)
  --port <n>         agent TCP port (default ${DEFAULT_AGENT_PORT})
  --out <dir>        report directory for "run" and "campaign" (default: reports)
  --hang-ms <n>      campaign: length of the hang injected into every component
                     (default 200, 0 = kill only)
  --system <file>    system map (default: examples/demo.system.yaml). deploy starts
                     the demo control loop with the period it declares, doctor
                     compares that period with the target's timer, serve shows it
  --campaign <file>  serve: show a campaign result written by "faultline campaign"
  --http <n>         serve: HTTP port on 127.0.0.1 (default 8080)
  --no-open          serve: do not open the browser
  --timer-seconds <n> doctor: how long each timer period is measured (default 5)
  --simulate         serve: no target; a built-in simulator invents the numbers
                     (development mode for UI work, never for measurements)

Exit codes: 0 all budgets met, 1 at least one budget violated, 2 tool error.`;

/** Thrown for wrong command-line usage. */
class UsageError extends Error {}

interface Args {
  command: string;
  positional: string[];
  target: string | undefined;
  port: number;
  out: string;
  hangMs: number;
  system: string | undefined;
  campaign: string | undefined;
  http: number;
  open: boolean;
  simulate: boolean;
  timerSeconds: number;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    command: argv[0] ?? 'help',
    positional: [],
    target: process.env.FAULTLINE_TARGET,
    port: DEFAULT_AGENT_PORT,
    out: 'reports',
    hangMs: 200,
    system: undefined,
    campaign: undefined,
    http: 8080,
    open: true,
    simulate: false,
    timerSeconds: 5,
  };
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    const value = (): string => {
      const next = argv[++i];
      if (next === undefined) {
        throw new UsageError(`${arg} needs a value`);
      }
      return next;
    };
    if (arg === '--target') args.target = value();
    else if (arg === '--port') args.port = Number(value());
    else if (arg === '--out') args.out = value();
    else if (arg === '--hang-ms') args.hangMs = Number(value());
    else if (arg === '--system') args.system = value();
    else if (arg === '--campaign') args.campaign = value();
    else if (arg === '--http') args.http = Number(value());
    else if (arg === '--no-open') args.open = false;
    else if (arg === '--simulate') args.simulate = true;
    else if (arg === '--timer-seconds') args.timerSeconds = Number(value());
    else if (arg.startsWith('--')) throw new UsageError(`unknown option ${arg}`);
    else args.positional.push(arg);
  }
  if (!Number.isInteger(args.port) || args.port < 1 || args.port > 65535) {
    throw new UsageError('--port must be a TCP port number');
  }
  if (!Number.isInteger(args.http) || args.http < 1 || args.http > 65535) {
    throw new UsageError('--http must be a TCP port number');
  }
  if (!Number.isInteger(args.timerSeconds) || args.timerSeconds < 1 || args.timerSeconds > 120) {
    throw new UsageError('--timer-seconds must be 1..120');
  }
  if (!Number.isInteger(args.hangMs) || args.hangMs < 0 || args.hangMs > 5000) {
    throw new UsageError('--hang-ms must be 0..5000');
  }
  return args;
}

function requireTarget(args: Args): string {
  if (args.target === undefined || args.target === '') {
    throw new UsageError('target address missing: pass --target <ip> or set FAULTLINE_TARGET');
  }
  return args.target;
}

// host/cli/dist/main.js -> repository root
const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..');

function script(name: string, scriptArgs: string[], capture = false): { status: number; output: string } {
  const result = spawnSync(process.execPath, [path.join(repoRoot, 'scripts', name), ...scriptArgs], {
    encoding: 'utf8',
    stdio: capture ? 'pipe' : 'inherit',
  });
  if (result.error !== undefined) {
    throw new RunError(`cannot run ${name}: ${result.error.message}`);
  }
  return { status: result.status ?? 2, output: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() };
}

function systemFromArgs(args: Args): SystemMap {
  const file = args.system ?? path.join(repoRoot, 'examples', 'demo.system.yaml');
  return parseSystemMap(read(file), path.basename(file));
}

// ---------------------------------------------------------------- doctor

type Level = 'ok' | 'warn' | 'fail';

function report(level: Level, title: string, detail: string): Level {
  const tag = level === 'ok' ? '[ ok ]' : level === 'warn' ? '[warn]' : '[FAIL]';
  console.log(`${tag} ${title}${detail === '' ? '' : `: ${detail}`}`);
  return level;
}

/** Periods tried by the timer check, shortest first. */
const CANDIDATE_PERIODS_MS = [10, 20, 50, 100];

/**
 * Runs a periodic timer on the target at several periods and counts, the way
 * the demo controller counts deadline misses, the periods in which no pulse
 * arrived. Suggests the shortest period that was kept together with every
 * longer one (a single clean short period next to a dirty longer one is luck).
 */
function timerCheck(args: Args, target: string, mapPeriodMs: number | null, mapName: string, actualPeriodMs: number | null): Level {
  const command = CANDIDATE_PERIODS_MS.map(
    (ms) => `bin/fljitter -p ${ms * 1000} -n ${Math.round((args.timerSeconds * 1000) / ms)}`,
  ).join('; ');
  const jitter = script('target-exec.mjs', ['--target', target, command], true);
  const runs = [
    ...jitter.output.matchAll(/period_us=(\d+)[\s\S]*?periods without a pulse: (\d+) of (\d+) \(([0-9.]+) %\), drift (\d+) us/g),
  ].map((m) => ({
    periodMs: Number(m[1]) / 1000,
    skipped: Number(m[2]),
    periods: Number(m[3]),
    percent: m[4] as string,
    driftMs: Number(m[5]) / 1000,
  }));
  if (jitter.status !== 0 || runs.length !== CANDIDATE_PERIODS_MS.length) {
    return report('warn', 'Target timer precision', 'could not run bin/fljitter (run "faultline deploy" first)');
  }

  const firstKept = runs.findIndex((_, i) => runs.slice(i).every((r) => r.skipped === 0));
  const suitable = firstKept === -1 ? undefined : runs[firstKept];
  const advice =
    suitable === undefined
      ? `no period up to ${CANDIDATE_PERIODS_MS.at(-1)} ms was kept in this measurement; deadline checks are not meaningful on this target right now`
      : `suggested control-loop period: ${suitable.periodMs} ms or longer`;

  let level: Level = 'ok';
  let verdict = '';
  if (mapPeriodMs !== null) {
    if (suitable === undefined || mapPeriodMs < suitable.periodMs) {
      level = 'warn';
      verdict = `; system "${mapName}" declares ${mapPeriodMs} ms: expect deadline misses with no fault injected`;
    } else {
      verdict = `; system "${mapName}" declares ${mapPeriodMs} ms: ok`;
    }
    if (actualPeriodMs !== null && Math.abs(actualPeriodMs - mapPeriodMs) > 0.0005) {
      level = 'warn';
      verdict += `, but the loop on the target runs at ${actualPeriodMs} ms (run "faultline deploy" with this system map)`;
    }
  } else if (suitable === undefined) {
    level = 'warn';
  }
  report(level, 'Target timer precision', `${advice}${verdict}`);
  for (const r of runs) {
    console.log(
      `         ${String(r.periodMs).padStart(3)} ms timer: ${r.skipped} of ${r.periods} periods without a pulse (${r.percent} %), ` +
        `drift ${r.driftMs.toFixed(0)} ms${r === suitable ? '   <- shortest period kept' : ''}`,
    );
  }
  console.log(
    `         (${args.timerSeconds} s per period. Timer quality of a virtual machine changes over time: repeat, or use --timer-seconds 30.)`,
  );
  return level;
}

async function doctor(args: Args): Promise<number> {
  const target = requireTarget(args);
  const levels: Level[] = [];
  let actualPeriodMs: number | null = null;

  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
  levels.push(
    major > 22 || (major === 22 && minor >= 18)
      ? report('ok', 'Node.js', process.versions.node)
      : report('fail', 'Node.js', `${process.versions.node} is too old, 22.18 or newer is required`),
  );

  const toolchain = script('build-target.mjs', ['--check'], true);
  levels.push(
    toolchain.status === 0
      ? report('ok', 'QNX toolchain', toolchain.output)
      : report('fail', 'QNX toolchain', toolchain.output),
  );

  const ssh = script('target-exec.mjs', ['--target', target, 'uname -sr'], true);
  levels.push(
    ssh.status === 0
      ? report('ok', 'Target over SSH', ssh.output)
      : report('fail', 'Target over SSH', ssh.output || 'no answer (is the target running, is root SSH enabled?)'),
  );

  try {
    const agent = await AgentClient.connect(target, args.port);
    try {
      const hello = await agent.request('HELLO', 'hello');
      levels.push(
        hello.protocol === PROTOCOL_VERSION
          ? report('ok', 'Agent', `faultd ${hello.version}, protocol ${hello.protocol}, ${hello.os} ${hello.qnx} (${hello.machine})`)
          : report('fail', 'Agent', `protocol ${hello.protocol}, this tool needs ${PROTOCOL_VERSION}: run "faultline deploy"`),
      );
      try {
        const stats = await agent.request('STATS', 'stats');
        actualPeriodMs = stats.period_us / 1000;
        levels.push(report('ok', 'Control loop status', `${stats.cycles} cycles, period ${actualPeriodMs} ms`));
      } catch (err) {
        levels.push(report('warn', 'Control loop status', `${(err as Error).message} (deadline checks will be unavailable)`));
      }
    } finally {
      agent.close();
    }
  } catch (err) {
    levels.push(report('fail', 'Agent', `${(err as Error).message}: run "faultline deploy"`));
  }

  // Timer precision decides which control-loop periods this target can keep.
  if (ssh.status === 0) {
    const system = systemFromArgs(args);
    levels.push(timerCheck(args, target, loopPeriodMs(system), system.name, actualPeriodMs));
  }

  const failed = levels.includes('fail');
  console.log(failed ? '\nNot ready: fix the failed checks above.' : '\nReady.');
  return failed ? 2 : 0;
}

// ---------------------------------------------------------------- deploy

function deploy(args: Args): number {
  const target = requireTarget(args);
  if (script('build-target.mjs', []).status !== 0) {
    throw new RunError('target build failed');
  }
  // The demo control loop runs with the period the system map declares.
  const system = systemFromArgs(args);
  const periodMs = loopPeriodMs(system);
  const deployArgs = ['--target', target, '--start'];
  if (periodMs !== null) {
    if (!Number.isInteger(periodMs) || periodMs < 1 || periodMs > 999) {
      throw new ConfigError(`system "${system.name}": deadline.period_ms must be a whole number of milliseconds (1..999) to deploy the demo system`);
    }
    deployArgs.push('--period', String(periodMs));
    console.log(`control-loop period from system "${system.name}": ${periodMs} ms`);
  }
  if (script('deploy-target.mjs', deployArgs).status !== 0) {
    throw new RunError('deploy failed');
  }
  return 0;
}

// ---------------------------------------------------------------- run

function read(p: string): string {
  try {
    return readFileSync(p, 'utf8');
  } catch (err) {
    throw new ConfigError(`cannot read ${p}: ${(err as Error).message}`);
  }
}

function loadScenario(file: string): { system: SystemMap; scenario: Scenario } {
  const scenarioText = read(file);
  const systemFile = path.resolve(path.dirname(file), scenarioSystemPath(scenarioText, file));
  const system = parseSystemMap(read(systemFile), path.basename(systemFile));
  return { system, scenario: parseScenario(scenarioText, path.basename(file), system) };
}

function printSummary(run: RunResult): void {
  const rows = run.steps.map((s) => {
    const limit = s.checks.find((c) => c.name === 'recovered_within_ms')?.limit;
    return [
    String(s.index + 1),
    s.kind,
    s.target,
    s.recovered === null ? '-' : s.recovery_ms === null ? 'not recovered' : `${s.recovery_ms.toFixed(1)} ms`,
    limit === undefined ? '-' : `${limit} ms`,
    s.deadline === null ? '-' : `${s.deadline.excess} (of ${s.deadline.missed})`,
    s.verdict,
  ];
  });
  const header = ['#', 'fault', 'target', 'recovery', 'budget', 'excess misses', 'verdict'];
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const line = (cells: string[]): string => `  ${cells.map((c, i) => c.padEnd(widths[i] ?? 0)).join('  ')}`;
  console.log(`\n${line(header)}`);
  console.log(line(widths.map((w) => '-'.repeat(w))));
  rows.forEach((r) => console.log(line(r)));
}

async function run(args: Args): Promise<number> {
  const file = args.positional[0];
  if (file === undefined) {
    throw new UsageError('run needs a scenario file');
  }
  const target = requireTarget(args);
  const { system, scenario } = loadScenario(file);

  const agent = await connectAgent(target, args.port);
  let result: RunResult;
  try {
    console.log(`FaultLine ${TOOL_VERSION}: scenario "${scenario.name}" on system "${system.name}"`);
    result = await runScenario(agent, system, scenario, { log: (l) => console.log(l) });
  } finally {
    agent.close();
  }

  mkdirSync(args.out, { recursive: true });
  const base = path.join(args.out, scenario.name);
  writeFileSync(`${base}.json`, toJson(result));
  writeFileSync(`${base}.html`, toHtml(result));
  writeFileSync(`${base}.junit.xml`, toJUnit(result));

  printSummary(result);
  console.log(
    `\nResult: ${result.verdict} (${result.summary.passed}/${result.summary.steps} steps met their budgets) ` +
      `on ${result.target.os} ${result.target.release}`,
  );
  // Forward slashes on every host, so the line can be pasted into docs and CI logs.
  const shown = base.split(path.sep).join('/');
  console.log(`Reports: ${shown}.json  ${shown}.html  ${shown}.junit.xml`);
  return result.verdict === 'PASS' ? 0 : 1;
}

// ---------------------------------------------------------------- campaign

function connectAgent(target: string, port: number): Promise<AgentClient> {
  return AgentClient.connect(target, port).catch((err: Error) => {
    throw new RunError(`${err.message}; is the agent running? Try "faultline deploy"`);
  });
}

function printMatrix(campaign: CampaignResult): void {
  const header = ['fault', ...campaign.components, 'verdict'];
  const rows = campaign.rows.map((r) => [r.label, ...r.cells.map((c) => (c.self ? `[${c.label}]` : c.label)), r.verdict]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const line = (cells: string[]): string => `  ${cells.map((c, i) => c.padEnd(widths[i] ?? 0)).join('  ')}`;
  console.log(`\n${line(header)}`);
  console.log(line(widths.map((w) => '-'.repeat(w))));
  rows.forEach((r) => console.log(line(r)));
  console.log('  [..] = the faulted component itself (time measured against its budget)');
}

async function campaign(args: Args): Promise<number> {
  const file = args.positional[0];
  if (file === undefined) {
    throw new UsageError('campaign needs a system map file');
  }
  const target = requireTarget(args);
  const system = parseSystemMap(read(file), path.basename(file));
  const agent = await connectAgent(target, args.port);
  let result: CampaignResult;
  try {
    console.log(`FaultLine ${TOOL_VERSION}: blast-radius campaign on system "${system.name}"`);
    result = await runCampaign(agent, system, { hang_ms: args.hangMs, log: (l) => console.log(l) });
  } finally {
    agent.close();
  }

  mkdirSync(args.out, { recursive: true });
  const base = path.join(args.out, `campaign-${system.name}`);
  writeFileSync(`${base}.json`, `${JSON.stringify(result, null, 2)}\n`);
  writeFileSync(`${base}.html`, campaignToHtml(result));
  writeFileSync(`${base}.junit.xml`, toJUnit(result.run));

  printMatrix(result);
  const s = result.summary;
  console.log(
    `\nResilience score: ${s.resilience_score}% (${s.within_budget}/${s.faults} faults inside every budget), ` +
      `slowest recovery ${s.slowest === null ? 'n/a' : `${s.slowest.recovery_ms.toFixed(1)} ms (${s.slowest.label})`}`,
  );
  const shown = base.split(path.sep).join('/');
  console.log(`Reports: ${shown}.json  ${shown}.html  ${shown}.junit.xml`);
  console.log(`Heat map in the dashboard: faultline serve --target <ip> --campaign ${shown}.json`);
  return result.run.verdict === 'PASS' ? 0 : 1;
}

// ---------------------------------------------------------------- serve

async function serveCommand(args: Args): Promise<number> {
  const system = systemFromArgs(args);
  const loaded = args.campaign === undefined ? null : (JSON.parse(read(args.campaign)) as CampaignResult);
  if (loaded !== null && (!Array.isArray(loaded.rows) || loaded.run === undefined)) {
    throw new ConfigError(`${args.campaign}: not a campaign result written by "faultline campaign"`);
  }
  const agent: Agent = args.simulate ? new SimAgent(loopPeriodMs(system) ?? 10) : await connectAgent(requireTarget(args), args.port);
  try {
    await serve({
      agent,
      system,
      mode: args.simulate ? 'simulator' : 'target',
      httpPort: args.http,
      staticDir: path.join(repoRoot, 'host', 'dashboard', 'dist'),
      campaign: loaded,
      open: args.open,
    });
  } finally {
    agent.close();
  }
  return 0;
}

// ---------------------------------------------------------------- main

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  switch (args.command) {
    case 'doctor':
      return doctor(args);
    case 'deploy':
      return deploy(args);
    case 'run':
      return run(args);
    case 'campaign':
      return campaign(args);
    case 'serve':
      return serveCommand(args);
    case 'help':
    case '--help':
    case '-h':
      console.log(USAGE);
      return 0;
    case '--version':
      console.log(TOOL_VERSION);
      return 0;
    default:
      throw new UsageError(`unknown command "${args.command}"`);
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    if (err instanceof UsageError) {
      console.error(`faultline: ${err.message}\n\n${USAGE}`);
    } else if (err instanceof ConfigError || err instanceof RunError) {
      console.error(`faultline: ${err.message}`);
    } else {
      console.error(`faultline: ${err instanceof Error ? err.message : String(err)}`);
    }
    process.exitCode = 2;
  },
);
