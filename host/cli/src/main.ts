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
  TOOL_VERSION,
  parseScenario,
  parseSystemMap,
  runScenario,
  scenarioSystemPath,
  toHtml,
  toJUnit,
  toJson,
  type RunResult,
  type Scenario,
  type SystemMap,
} from '@faultline/core';

const USAGE = `faultline ${TOOL_VERSION} - fault injection and recovery verification for QNX 8.0

Usage:
  faultline doctor --target <ip>                 check toolchain, target and agent
  faultline deploy --target <ip>                 build, copy and start demo system + agent
  faultline run <scenario.yaml> --target <ip>    run a scenario and write reports

Options:
  --target <ip>   address of the QNX target (or set FAULTLINE_TARGET)
  --port <n>      agent TCP port (default ${DEFAULT_AGENT_PORT})
  --out <dir>     report directory for "run" (default: reports)

Exit codes: 0 all budgets met, 1 at least one budget violated, 2 tool error.`;

/** Thrown for wrong command-line usage. */
class UsageError extends Error {}

interface Args {
  command: string;
  positional: string[];
  target: string | undefined;
  port: number;
  out: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    command: argv[0] ?? 'help',
    positional: [],
    target: process.env.FAULTLINE_TARGET,
    port: DEFAULT_AGENT_PORT,
    out: 'reports',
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
    else if (arg.startsWith('--')) throw new UsageError(`unknown option ${arg}`);
    else args.positional.push(arg);
  }
  if (!Number.isInteger(args.port) || args.port < 1 || args.port > 65535) {
    throw new UsageError('--port must be a TCP port number');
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

// ---------------------------------------------------------------- doctor

type Level = 'ok' | 'warn' | 'fail';

function report(level: Level, title: string, detail: string): Level {
  const tag = level === 'ok' ? '[ ok ]' : level === 'warn' ? '[warn]' : '[FAIL]';
  console.log(`${tag} ${title}${detail === '' ? '' : `: ${detail}`}`);
  return level;
}

async function doctor(args: Args): Promise<number> {
  const target = requireTarget(args);
  const levels: Level[] = [];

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
        levels.push(report('ok', 'Control loop status', `${stats.cycles} cycles, period ${stats.period_us / 1000} ms`));
      } catch (err) {
        levels.push(report('warn', 'Control loop status', `${(err as Error).message} (deadline checks will be unavailable)`));
      }
    } finally {
      agent.close();
    }
  } catch (err) {
    levels.push(report('fail', 'Agent', `${(err as Error).message}: run "faultline deploy"`));
  }

  // Timer precision decides how meaningful millisecond budgets are on this target.
  if (ssh.status === 0) {
    const jitter = script('target-exec.mjs', ['--target', target, 'bin/fljitter -n 200'], true);
    const late = /pulses later than one period: (\d+) of (\d+)/.exec(jitter.output);
    const stats = /p50=(\d+) p90=(\d+) p99=(\d+) max=(\d+)/.exec(jitter.output);
    if (jitter.status !== 0 || late === null || stats === null) {
      levels.push(report('warn', 'Target timer precision', 'could not run bin/fljitter (deploy first)'));
    } else {
      const summary = `10 ms timer pulses arrive p50 ${stats[1]} us / p99 ${stats[3]} us / max ${stats[4]} us late`;
      levels.push(
        Number(late[1]) === 0 && Number(stats[3]) < 2000
          ? report('ok', 'Target timer precision', summary)
          : report(
              'warn',
              'Target timer precision',
              `${summary}; ${late[1]} of ${late[2]} more than one period late. ` +
                'Expect baseline deadline misses and inflated recovery times (typical for a virtual machine).',
            ),
      );
    }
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
  if (script('deploy-target.mjs', ['--target', target, '--start']).status !== 0) {
    throw new RunError('deploy failed');
  }
  return 0;
}

// ---------------------------------------------------------------- run

function loadScenario(file: string): { system: SystemMap; scenario: Scenario } {
  const read = (p: string): string => {
    try {
      return readFileSync(p, 'utf8');
    } catch (err) {
      throw new ConfigError(`cannot read ${p}: ${(err as Error).message}`);
    }
  };
  const scenarioText = read(file);
  const systemFile = path.resolve(path.dirname(file), scenarioSystemPath(scenarioText, file));
  const system = parseSystemMap(read(systemFile), path.basename(systemFile));
  return { system, scenario: parseScenario(scenarioText, path.basename(file), system) };
}

function printSummary(run: RunResult): void {
  const rows = run.steps.map((s) => [
    String(s.index + 1),
    s.kind,
    s.target,
    s.recovery_ms === null ? 'not recovered' : `${s.recovery_ms.toFixed(1)} ms`,
    `${s.checks.find((c) => c.name === 'recovered_within_ms')?.limit ?? s.budget_ms} ms`,
    s.deadline === null ? '-' : `${s.deadline.excess} (of ${s.deadline.missed})`,
    s.verdict,
  ]);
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

  const agent = await AgentClient.connect(target, args.port).catch((err: Error) => {
    throw new RunError(`${err.message}; is the agent running? Try "faultline deploy"`);
  });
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
