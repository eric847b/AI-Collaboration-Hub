#!/usr/bin/env node
/**
 * ops-dashboard-refresh-guard.mjs — regression guard for the OPS Dashboard
 * refresh loop (hourly "docs: auto-refresh OPS Dashboard" PRs, Dec 2026).
 *
 * The loop had two ingredients in .github/workflows/ops-dashboard-refresh.yml:
 *   1. `push` fired on every push that touched docs/** — including the
 *      dashboard's own commit landing on main, and pushes to PR branches.
 *   2. The regenerate step always passed `--refresh`, which restamps every
 *      section even when no content changed, so the file always differed and a
 *      PR was always opened. Merging it pushed to main -> back to 1.
 *
 * This guard checks the workflow text (no YAML dependency) for:
 *   G1 push trigger is restricted to `branches: [main]`
 *   G2 push `paths` excludes the generated dashboard itself
 *   G3 the regenerate step does not pass `--refresh` unconditionally; when it
 *      is event-dependent, the push branch must be the plain (idempotent) call
 *   G4 no direct push to main and no auto-merge in the workflow (issue #948)
 * and, behaviourally, that the generator is idempotent without `--refresh`.
 *
 * Usage: node tools/ops-dashboard-refresh-guard.mjs [--self-test] [--file <yml>]
 * Exit:  0 all guards pass, 1 a guard failed, 2 usage error.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_WF = path.join(ROOT, '.github', 'workflows', 'ops-dashboard-refresh.yml');
const DASHBOARD = 'docs/metrics/OPS-DASHBOARD.md';

const indentOf = (line) => line.length - line.trimStart().length;
const isBlank = (line) => line.trim() === '' || line.trim().startsWith('#');

/** Return the lines of the block that starts at a line matching `re`, i.e.
 *  subsequent lines indented deeper than it (comments/blanks kept). */
function blockAfter(lines, re) {
  const i = lines.findIndex((l) => re.test(l) && !l.trim().startsWith('#'));
  if (i < 0) return null;
  const base = indentOf(lines[i]);
  const out = [];
  for (let j = i + 1; j < lines.length; j++) {
    const l = lines[j];
    if (!isBlank(l) && indentOf(l) <= base) break;
    out.push(l);
  }
  return out;
}

/** Parse a YAML list of quoted/unquoted scalars inside a block. */
function listItems(block) {
  const items = [];
  for (const l of block) {
    const m = l.match(/^\s*-\s*(.+?)\s*$/);
    if (!m) continue;
    items.push(m[1].replace(/^["']|["']$/g, ''));
  }
  return items;
}

export function checkWorkflow(text) {
  const lines = text.split(/\r?\n/);
  const results = [];
  const add = (id, ok, detail) => results.push({ id, ok, detail });

  const onBlock = blockAfter(lines, /^on:\s*$/) || [];
  const pushBlock = blockAfter(onBlock, /^\s+push:\s*$/);

  // G1
  if (!pushBlock) {
    add('G1', true, 'no push trigger (loop cannot start from a push)');
  } else {
    const branches = pushBlock.find((l) => /^\s+branches:\s*\[.*\]\s*$/.test(l));
    const list = branches ? branches.match(/\[(.*)\]/)[1].split(',').map((s) => s.trim().replace(/^["']|["']$/g, '')) : [];
    const ok = list.length === 1 && list[0] === 'main';
    add('G1', ok, ok ? 'push restricted to branches: [main]' : 'push trigger is not restricted to branches: [main]');
  }

  // G2
  if (!pushBlock) {
    add('G2', true, 'no push trigger');
  } else {
    const pathsBlock = blockAfter(pushBlock, /^\s+paths:\s*$/);
    const ignoreBlock = blockAfter(pushBlock, /^\s+paths-ignore:\s*$/);
    const paths = pathsBlock ? listItems(pathsBlock) : null;
    const ignore = ignoreBlock ? listItems(ignoreBlock) : [];
    let ok = false;
    let detail = '';
    if (paths) {
      ok = paths.includes('!' + DASHBOARD);
      detail = ok ? `push paths excludes ${DASHBOARD}` : `push paths does not exclude ${DASHBOARD}`;
    } else if (ignore.length) {
      ok = ignore.includes(DASHBOARD);
      detail = ok ? `push paths-ignore excludes ${DASHBOARD}` : `push paths-ignore does not exclude ${DASHBOARD}`;
    } else {
      detail = 'push trigger has no paths filter (fires on every push, including the dashboard)';
    }
    add('G2', ok, detail);
  }

  // G3
  const steps = lines;
  const regenIdx = steps.findIndex((l) => /-\s*name:\s*Regenerate OPS Dashboard/.test(l));
  if (regenIdx < 0) {
    add('G3', false, 'step "Regenerate OPS Dashboard" not found');
  } else {
    const base = indentOf(steps[regenIdx]);
    const body = [];
    for (let j = regenIdx + 1; j < steps.length; j++) {
      const l = steps[j];
      if (!isBlank(l) && indentOf(l) <= base && /^\s*-\s/.test(l)) break;
      body.push(l);
    }
    const code = body.filter((l) => !l.trim().startsWith('#'));
    const refreshLines = code.filter((l) => /ops-dashboard\.mjs\s+--refresh/.test(l));
    const plainLines = code.filter((l) => /node\s+tools\/ops-dashboard\.mjs\s*$/.test(l));
    if (refreshLines.length === 0) {
      add('G3', true, 'regenerate step never passes --refresh');
    } else {
      // event-dependent? look for an if/case on github.event_name (directly or via env)
      const text2 = code.join('\n');
      const conditional = /\bif\b[^\n]*(\$EVENT_NAME|github\.event_name)|\bcase\b[^\n]*(\$EVENT_NAME|github\.event_name)/.test(text2);
      if (!conditional) {
        add('G3', false, 'regenerate step passes --refresh unconditionally');
      } else {
        // Determine which branch of `if [ "$EVENT_NAME" = "push" ]; then ... else ... fi`
        const m = text2.match(/if\s+\[\s*"?\$\{?EVENT_NAME\}?"?\s*=\s*"?push"?\s*\];\s*then([\s\S]*?)\belse\b([\s\S]*?)\bfi\b/);
        if (!m) {
          add('G3', false, 'regenerate step is conditional but the push branch could not be identified');
        } else {
          const thenPart = m[1];
          const elsePart = m[2];
          const ok = !/--refresh/.test(thenPart) && /ops-dashboard\.mjs/.test(thenPart) && /--refresh/.test(elsePart);
          add('G3', ok, ok ? 'push events regenerate idempotently (no --refresh); schedule/dispatch keep --refresh'
            : 'push branch of the regenerate step still passes --refresh');
        }
      }
    }
    void plainLines;
  }

  // G4
  const bad = [];
  lines.forEach((l, i) => {
    if (l.trim().startsWith('#')) return;
    if (/git\s+push\b/.test(l) && !/origin\s+"?\$BRANCH/.test(l) && !/origin\s+"?\$\{BRANCH\}/.test(l)) bad.push(`L${i + 1}: git push not limited to $BRANCH`);
    if (/git\s+push\b[^\n]*\b(origin\s+)?(HEAD:)?main\b/.test(l)) bad.push(`L${i + 1}: git push to main`);
    if (/gh\s+pr\s+merge\b|--auto\b|enablePullRequestAutoMerge/.test(l)) bad.push(`L${i + 1}: auto-merge`);
  });
  add('G4', bad.length === 0, bad.length ? bad.join('; ') : 'no direct push to main, no auto-merge');

  return results;
}

/** Behavioural check: without --refresh a second generation writes nothing. */
function generatorIdempotent() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'opsdash-guard-'));
  const out = path.join(tmp, 'dash.md');
  const tool = path.join(ROOT, 'tools', 'ops-dashboard.mjs');
  const run = (extra) => spawnSync(process.execPath, [tool, '--out', out, ...extra], { cwd: ROOT, encoding: 'utf8' });
  try {
    const a = run([]);
    if (a.status !== 0 || !fs.existsSync(out)) return { ok: false, detail: 'first generation failed' };
    const first = fs.readFileSync(out, 'utf8');
    const b = run([]);
    const second = fs.readFileSync(out, 'utf8');
    const idem = b.status === 0 && first === second && /unchanged/.test(b.stdout);
    const c = run(['--refresh']);
    const third = fs.readFileSync(out, 'utf8');
    const refreshChanges = c.status === 0 && third !== second;
    return {
      ok: idem,
      detail: `plain re-run ${idem ? 'left file byte-identical' : 'REWROTE the file'}; --refresh ${refreshChanges ? 'restamps (expected)' : 'did not change file'}`,
    };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function selfTest() {
  const good = fs.readFileSync(DEFAULT_WF, 'utf8');
  const cases = [];
  const t = (name, text, id, expectOk) => {
    const r = checkWorkflow(text).find((x) => x.id === id);
    cases.push({ name, pass: r && r.ok === expectOk });
  };
  const all = checkWorkflow(good);
  cases.push({ name: 'current workflow passes all guards', pass: all.every((r) => r.ok) });

  const noBranches = good.replace(/^\s*branches: \[main\]\n/m, '');
  t('G1 catches missing branches filter', noBranches, 'G1', false);
  t('G1 accepts branches [main]', good, 'G1', true);

  const noExcl = good.replace(/^\s*- "!docs\/metrics\/OPS-DASHBOARD\.md"\n/m, '');
  t('G2 catches missing dashboard exclusion', noExcl, 'G2', false);

  const unconditional = good.replace(
    / {8}env:\n {10}EVENT_NAME:[^\n]*\n {8}run: \|\n(?: {10}[^\n]*\n| {12}[^\n]*\n)+/,
    '        run: node tools/ops-dashboard.mjs --refresh\n',
  );
  t('G3 catches unconditional --refresh', unconditional, 'G3', false);
  t('G3 mutation actually changed text', unconditional === good ? 'x' : unconditional, 'G3', false);
  cases[cases.length - 1].pass = unconditional !== good;

  const swapped = good
    .replace(/(then\n\s*)node tools\/ops-dashboard\.mjs\n/, '$1node tools/ops-dashboard.mjs --refresh\n')
    .replace(/(else\n\s*)node tools\/ops-dashboard\.mjs --refresh\n/, '$1node tools/ops-dashboard.mjs\n');
  t('G3 catches swapped branches (push uses --refresh)', swapped, 'G3', false);

  const directPush = good + '\n      - run: git push origin main\n';
  t('G4 catches direct push to main', directPush, 'G4', false);
  const autoMerge = good + '\n      - run: gh pr merge --auto 1\n';
  t('G4 catches auto-merge', autoMerge, 'G4', false);

  let fails = 0;
  for (const c of cases) {
    console.log(`  ${c.pass ? 'ok  ' : 'FAIL'} ${c.name}`);
    if (!c.pass) fails++;
  }
  console.log(`ops-dashboard-refresh-guard self-test: ${cases.length - fails}/${cases.length} passed`);
  return fails === 0 ? 0 : 1;
}

function main(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log('Usage: node tools/ops-dashboard-refresh-guard.mjs [--self-test] [--file <workflow.yml>]');
    return 0;
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--self-test') continue;
    if (a === '--file') { i++; continue; }
    console.error(`ops-dashboard-refresh-guard: unknown argument "${a}" (see --help)`);
    return 2;
  }
  if (argv.includes('--self-test')) return selfTest();
  const fi = argv.indexOf('--file');
  const file = fi >= 0 ? argv[fi + 1] : DEFAULT_WF;
  if (!file || !fs.existsSync(file)) {
    console.error(`ops-dashboard-refresh-guard: workflow not found: ${file}`);
    return 2;
  }
  const results = checkWorkflow(fs.readFileSync(file, 'utf8'));
  const gen = generatorIdempotent();
  results.push({ id: 'G5', ok: gen.ok, detail: `generator idempotence: ${gen.detail}` });
  let fails = 0;
  for (const r of results) {
    console.log(`  ${r.ok ? 'ok  ' : 'FAIL'} ${r.id} ${r.detail}`);
    if (!r.ok) fails++;
  }
  console.log(`ops-dashboard-refresh-guard: ${results.length - fails}/${results.length} guards passed (${path.relative(ROOT, file)})`);
  return fails ? 1 : 0;
}

process.exit(main(process.argv.slice(2)));
