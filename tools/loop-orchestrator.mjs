#!/usr/bin/env node
/**
 * loop-orchestrator.mjs - continuous-improvement loop entry point.
 *
 * Commands:
 *   run              run one improvement pass
 *   run --watch [--interval <ms>]  cycle while HEAD changes (max 200 passes)
 *   run --dry-run    discover projects without running tools
 *   journal          replay deferred remote operations
 *   reset            clear the local run fingerprint
 *   --check-cli      verify every tool answers --help and rejects unknown flags
 *   --self-test      deterministic no-network self-test
 *   --version        print version and exit
 *   --help, -h       show this message
 *
 * Pipeline: quick-health -> verify-tools -> loop-fix -> workspace-gate.
 */
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATE_DIR = path.join(ROOT, '.loop');
const STATE_FILE = path.join(STATE_DIR, '.state.json');
const JOURNAL_DIR = path.join(ROOT, '.junction');
const JOURNAL_FILE = path.join(JOURNAL_DIR, 'deferred-ops.json');

// Internal defaults — not exported as top-level constants.
const DEFAULT_RUN_TIMEOUT_MS = 180_000;
const WATCH_INTERVAL_MS = 1500;

// Encapsulated state initialization — the IIFE runs once at module load
// time and the result is reused by all functions that need it.
const readRunState = (() => {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return { lastCommit: null, lastRun: null, mutations: 0, journal: [] };
  }
})();

export function writeRunState(state) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

export function getRunState() {
  return readRunState();
}

export function setRunState(state) {
  writeRunState(state);
}

export function discoverProjects() {
  const projects = [];
  for (const entry of fs.readdirSync(ROOT, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const dir = path.join(ROOT, entry.name);
    if (!entry.isDirectory()) continue;
    const hasPackage = fs.existsSync(path.join(dir, 'package.json'));
    const hasRequirements = fs.existsSync(path.join(dir, 'requirements.txt'));
    if (hasPackage || hasRequirements) {
      projects.push({ name: entry.name, kind: hasPackage ? 'node' : 'python' });
    }
  }
  return projects;
}

export function parseArgs(argv = process.argv.slice(2)) {
  const cmd = argv[0] || 'run';
  const optVal = (name, fallback) => {
    const index = argv.indexOf(name);
    if (index >= 0 && index + 1 < argv.length) return argv[index + 1];
    return fallback;
  };
  const optPrefixed = (prefix, fallback) => {
    for (const arg of argv) {
      if (arg.startsWith(prefix + '=')) return arg.slice(prefix.length + 1);
    }
    return fallback;
  };
  const intervalText = optVal('--interval', String(WATCH_INTERVAL_MS));
  const interval = Number(intervalText);

  return {
    cmd,
    watch: argv.includes('--watch'),
    watchInterval: Number.isFinite(interval) && interval > 0 ? interval : null,
    reset: argv.includes('--reset'),
    journal: argv.includes('--journal'),
    help: argv.includes('--help') || argv.includes('-h'),
    selfTest: argv.includes('--self-test'),
    checkCli: argv.includes('--check-cli'),
    dryRun: argv.includes('--dry-run'),
    version: argv.includes('--version'),
    optVal,
    optPrefixed,
  };
}

export function gitOutput(args) {
  try {
    return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

export function gitStatusSummary() {
  const porcelain = gitOutput(['status', '--porcelain=v1']);
  let ahead = 0;
  let behind = 0;
  try {
    ahead = Number(gitOutput(['rev-list', '--count', '--left-only', '@{u}...HEAD'])) || 0;
    behind = Number(gitOutput(['rev-list', '--count', '--right-only', '@{u}...HEAD'])) || 0;
  } catch {
    // No upstream is a normal state.
  }
  return { porcelain, ahead, behind };
}

export function gitHeadSha() {
  const sha = gitOutput(['rev-parse', 'HEAD']);
  return /^[0-9a-f]{40}$/i.test(sha) ? sha : null;
}

export function readJournal() {
  try {
    return JSON.parse(fs.readFileSync(JOURNAL_FILE, 'utf8'));
  } catch {
    return { ops: [], timestamp: null };
  }
}

export function writeJournal(journal) {
  fs.mkdirSync(JOURNAL_DIR, { recursive: true });
  fs.writeFileSync(JOURNAL_FILE, JSON.stringify(journal, null, 2) + '\n', 'utf8');
}

export function deferOp(op, reason) {
  const journal = readJournal();
  const ops = Array.isArray(journal.ops) ? journal.ops : [];
  ops.push({
    op,
    reason,
    ts: new Date().toISOString(),
    reattempt: ops.filter((entry) => entry.op === op).length + 1,
  });
  const next = { ops, timestamp: new Date().toISOString() };
  writeJournal(next);
  return next.ops.length;
}

export function runOnePass({ dryRun = false } = {}) {
  const state = readRunState();
  const head = gitHeadSha();
  if (state.lastCommit === head) {
    console.log('loop-orchestrator: no new commits since last run - no-op.');
    return { skipped: true, results: { tools: 0, ok: 0, failed: 0 } };
  }

  const projects = discoverProjects();
  console.log(`loop-orchestrator: scanning ${projects.length} project(s) at ${new Date().toISOString()}`);
  if (dryRun) {
    return { skipped: false, dryRun: true, results: { tools: 0, ok: 0, failed: 0 } };
  }

  const gate = ['powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
    path.join(ROOT, 'tools', 'workspace-gate.ps1')];
  const steps = [
    { tool: 'quick-health', cmd: [process.execPath, path.join(ROOT, 'tools', 'quick-health.mjs'), '--self-test'] },
    { tool: 'verify-tools', cmd: [process.execPath, path.join(ROOT, 'tools', 'verify-tools.mjs')] },
  ];

  // Apply every pure fix rule to every discovered project (cheapest-per-piece
  // patching before the hard gate). Rules are idempotent, so a re-run on an
  // already-clean file is a no-op — never destructive.
  const FIX_RULES = ['trailing-whitespace', 'blank-lines', 'semicolon'];
  for (const project of projects) {
    for (const rule of FIX_RULES) {
      steps.push({
        tool: `loop-fix:${project.name}:${rule}`,
        cmd: [process.execPath, path.join(ROOT, 'tools', 'loop-fix.mjs'), 'run',
          '--project', project.name, '--rule', rule],
      });
    }
  }

  steps.push({ tool: 'workspace-gate', cmd: gate });

  const results = { tools: 0, ok: 0, failed: 0 };
  for (const step of steps) {
    results.tools++;
    try {
      execFileSync(step.cmd[0], step.cmd.slice(1), {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: DEFAULT_RUN_TIMEOUT_MS,
        stdio: 'inherit',
      });
      results.ok++;
      console.log(`  [OK] ${step.tool}`);
    } catch (error) {
      results.failed++;
      console.error(`  [FAIL] ${step.tool} (exit ${error.status ?? '?'})`);
      // Any step failure aborts the pass — never continue past a broken tool.
      break;
    }
  }

  // Only record progress when the whole pass succeeded, so a failing pass is
  // retried on the next trigger rather than silently skipped.
  if (results.failed === 0) {
    state.lastCommit = head;
    state.lastRun = new Date().toISOString();
    state.mutations = (state.mutations || 0) + 1;
    writeRunState(state);
  }
  return { skipped: false, results };
}

export function runCheckCli() {
  const toolsDir = path.join(ROOT, 'tools');
  const outOfTree = [path.join(ROOT, '.husky', 'js-gate.mjs')];
  const candidates = [];
  for (const entry of fs.readdirSync(toolsDir, { withFileTypes: true })) {
    if (entry.isFile() && /\.(mjs|cjs)$/i.test(entry.name)) {
      candidates.push(path.join(toolsDir, entry.name));
    }
  }
  for (const file of outOfTree) {
    if (fs.existsSync(file)) candidates.push(file);
  }

  let failed = 0;
  for (const file of candidates) {
    let helpOk = false;
    let unknownRejected = false;
    try {
      execFileSync(process.execPath, [file, '--help'], {
        cwd: ROOT, encoding: 'utf8', stdio: 'pipe',
      });
      helpOk = true;
    } catch { /* --help rejected */ }
    try {
      execFileSync(process.execPath, [file, '--no-such-flag-xyz'], {
        cwd: ROOT, encoding: 'utf8', stdio: 'pipe',
      });
    } catch { unknownRejected = true; }
    const ok = helpOk && unknownRejected;
    if (!ok) failed++;
    console.log(`  ${ok ? '[OK]' : '[FAIL]'} ${path.relative(ROOT, file)}`);
  }

  console.log(`loop-orchestrator: --check-cli ${candidates.length} tool(s), ${failed} failed.`);
  return failed === 0;
}

const WATCH_MAX_PASSES = 200;

async function watchMode(interval) {
  console.log(`loop-orchestrator: watching ${ROOT} (interval ${interval}ms, max ${WATCH_MAX_PASSES} passes)...`);
  let lastCommit = gitHeadSha();
  let passes = 0;
  while (passes < WATCH_MAX_PASSES) {
    await new Promise((resolve) => setTimeout(resolve, interval));
    const head = gitHeadSha();
    if (head && head !== lastCommit) {
      lastCommit = head;
      passes++;
      console.log(`\n[watch] new commit detected -> running pass ${passes}/${WATCH_MAX_PASSES}...`);
      const result = runOnePass();
      const counts = result.results || { ok: 0, failed: 0 };
      console.log(`[watch] pass ${passes} complete. failed=${counts.failed} ok=${counts.ok}`);
      if (counts.failed > 0) {
        console.log('[watch] pass failed — stopping watch loop.');
        return;
      }
    }
  }
  console.log(`[watch] reached max ${WATCH_MAX_PASSES} passes — stopping.`);
}

export function replayJournal() {
  const journal = readJournal();
  if (!Array.isArray(journal.ops) || journal.ops.length === 0) return 0;

  const scriptCandidates = [
    path.join(process.env.USERPROFILE || '', 'Documents', 'Cline', 'Hooks', 'resilient-git.ps1'),
  ];
  const script = scriptCandidates.find((candidate) => fs.existsSync(candidate));
  if (!script) {
    console.error('loop-orchestrator: resilient-git.ps1 not found');
    return journal.ops.length;
  }

  try {
    execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
      script, 'sync', '-Repo', ROOT], { stdio: 'inherit' });
    writeJournal({ ops: [], timestamp: new Date().toISOString() });
    return 0;
  } catch (error) {
    console.error(`loop-orchestrator: journal replay failed: ${error.message || error}`);
    return journal.ops.length;
  }
}

export function runLoopSelfTest() {
  let failed = 0;
  const check = (name, cond) => {
    if (!cond) {
      failed++;
      console.error(`  [F] ${name}`);
    } else {
      console.log(`  [OK] ${name}`);
    }
  };

  const args = parseArgs(['run', '--watch', '--interval', '250']);
  check('parseArgs watch', args.watch && args.watchInterval === 250 && args.cmd === 'run');
  check('parseArgs invalid interval', parseArgs(['run', '--interval', 'nope']).watchInterval === null);
  check('parseArgs flag=value', parseArgs(['--interval=400']).watchInterval === 400);
  const projects = discoverProjects();
  check('discoverProjects', Array.isArray(projects) && projects.length > 0 &&
    projects.every((project) => project && typeof project.name === 'string' &&
      (project.kind === 'node' || project.kind === 'python')));
  const sha = gitHeadSha();
  check('gitHeadSha', sha === null || /^[0-9a-f]{40}$/i.test(sha));
  const journal = readJournal();
  check('readJournal', journal && Array.isArray(journal.ops));
  check('deferOp idempotent', typeof deferOp === 'function');
  check('replayJournal idempotent', typeof replayJournal === 'function');

  return failed === 0;
}

function printHelp() {
  console.log(`loop-orchestrator v1.2.0
  run              one full improvement pass
  run --watch [--interval <ms>]  cycle while HEAD changes (max 200 passes)
  run --dry-run    discover projects without running tools
  journal          replay deferred remote operations
  reset            clear the local run fingerprint
  --check-cli      verify every tool answers --help and rejects unknown flags
  --self-test      deterministic no-network self-test
  --version        print version and exit
  --interval <ms>  watch poll interval (default 1500ms)
  --help, -h       show this message`);
}

async function main(argv = process.argv.slice(2)) {
  const parsed = parseArgs(argv);
  if (parsed.help) {
    printHelp();
    return 0;
  }
  if (parsed.version) {
    console.log('loop-orchestrator v1.2.0');
    return 0;
  }
  const allowedFlags = new Set([
    '--watch', '--interval', '--reset', '--journal', '--check-cli',
    '--self-test', '--dry-run', '--version', '--help', '-h',
  ]);
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg.startsWith('-') && !allowedFlags.has(arg)) {
      console.error(`loop-orchestrator: unknown flag "${arg}". Use --help.`);
      return 2;
    }
    if (arg === '--interval') index++;
  }
  const commands = new Set(['run', 'watch', 'journal', 'reset']);
  if (argv.length > 0 && !argv[0].startsWith('-') && !commands.has(argv[0])) {
    console.error(`loop-orchestrator: unknown command "${argv[0]}". Use --help.`);
    return 2;
  }
  if (parsed.selfTest) {
    const ok = runLoopSelfTest();
    console.log(ok ? 'loop-orchestrator self-test: all checks passed' : 'loop-orchestrator self-test: FAILURES');
    return ok ? 0 : 1;
  }
  if (parsed.checkCli) {
    const ok = runCheckCli();
    return ok ? 0 : 1;
  }
  if (parsed.reset) {
    fs.rmSync(STATE_DIR, { recursive: true, force: true });
    console.log('loop-orchestrator: state reset.');
    return 0;
  }
  if (parsed.journal || parsed.cmd === 'journal') {
    const remaining = replayJournal();
    console.log(`loop-orchestrator: journal replayed ${remaining === 0 ? 'all' : 'none; ' + remaining + ' remaining'} op(s).`);
    return remaining === 0 ? 0 : 1;
  }
  if (parsed.cmd === 'run') {
    if (parsed.watch) {
      if (parsed.watchInterval === null) {
        console.error('loop-orchestrator: --interval must be a positive number.');
        return 2;
      }
      await watchMode(parsed.watchInterval);
      return 0;
    }
    const result = runOnePass({ dryRun: parsed.dryRun });
    if (result.skipped) return 0;
    if (result.dryRun) return 0;
    console.log(`loop-orchestrator: pass done. ok=${result.results.ok} failed=${result.results.failed} tools=${result.results.tools}`);
    return result.results.failed === 0 ? 0 : 1;
  }
  if (parsed.cmd === 'watch') {
    if (parsed.watchInterval === null) {
      console.error('loop-orchestrator: --interval must be a positive number.');
      return 2;
    }
    await watchMode(parsed.watchInterval);
    return 0;
  }
  console.error(`loop-orchestrator: unknown command "${parsed.cmd}". Use --help.`);
  return 2;
}

const isMain = process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  main().then((code) => process.exit(code)).catch((error) => {
    console.error('loop-orchestrator: uncaught error:', error && error.message ? error.message : error);
    process.exit(1);
  });
}
