#!/usr/bin/env node
/**
 * perf-ledger-guard.mjs — regression guard for the Performance Monitoring
 * bundle-ledger write path (issue #948: no automated direct push to main).
 *
 * .github/workflows/performance-monitoring.yml used to commit
 * docs/metrics/bundle-history.json and run a bare `git push` to main on every
 * main push. It now commits to the dedicated ci/bundle-history branch and
 * opens/updates one review-gated PR. This guard checks the workflow text (no
 * YAML dependency) for:
 *   P1 push trigger is restricted to `branches: [main]`
 *   P2 push `paths` does not include the ledger and explicitly excludes it, so
 *      the ledger PR landing on main cannot re-run the workflow (loop guard)
 *   P3 every `git push` targets "$BRANCH" and BRANCH is ci/bundle-history;
 *      no push to main, no auto-merge
 *   P4 workflow-level permissions stay `contents: read`
 *   P5 every write step (git push / gh pr create) is gated to main push events
 *
 * Usage: node tools/perf-ledger-guard.mjs [--self-test] [--file <yml>]
 * Exit:  0 all guards pass, 1 a guard failed, 2 usage error.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_WF = path.join(ROOT, '.github', 'workflows', 'performance-monitoring.yml');
const LEDGER = 'docs/metrics/bundle-history.json';
const LEDGER_BRANCH = 'ci/bundle-history';
const USAGE = 'Usage: node tools/perf-ledger-guard.mjs [--self-test] [--file <workflow.yml>]';

const indentOf = (line) => line.length - line.trimStart().length;
const isBlank = (line) => line.trim() === '' || line.trim().startsWith('#');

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

function listItems(block) {
  const items = [];
  for (const l of block) {
    if (l.trim().startsWith('#')) continue;
    const m = l.match(/^\s*-\s*(.+?)\s*$/);
    if (m) items.push(m[1].replace(/^["']|["']$/g, ''));
  }
  return items;
}

/** Split the steps into { start, lines } chunks, one per `- name:`/`- uses:`/`- run:` item. */
function stepChunks(lines) {
  const chunks = [];
  const stepsIdx = lines.findIndex((l) => /^\s+steps:\s*$/.test(l));
  if (stepsIdx < 0) return chunks;
  let cur = null;
  let itemIndent = -1;
  for (let j = stepsIdx + 1; j < lines.length; j++) {
    const l = lines[j];
    if (!isBlank(l) && indentOf(l) <= indentOf(lines[stepsIdx])) break;
    if (/^\s*-\s/.test(l) && (itemIndent < 0 || indentOf(l) === itemIndent)) {
      itemIndent = indentOf(l);
      cur = { start: j + 1, lines: [l] };
      chunks.push(cur);
    } else if (cur) {
      cur.lines.push(l);
    }
  }
  return chunks;
}

export function checkWorkflow(text) {
  const lines = text.split(/\r?\n/);
  const results = [];
  const add = (id, ok, detail) => results.push({ id, ok, detail });

  const onBlock = blockAfter(lines, /^on:\s*$/) || [];
  const pushBlock = blockAfter(onBlock, /^\s+push:\s*$/);

  // P1
  if (!pushBlock) {
    add('P1', true, 'no push trigger');
  } else {
    const br = pushBlock.find((l) => /^\s+branches:\s*\[.*\]\s*$/.test(l));
    const list = br ? br.match(/\[(.*)\]/)[1].split(',').map((s) => s.trim().replace(/^["']|["']$/g, '')) : [];
    const ok = list.length === 1 && list[0] === 'main';
    add('P1', ok, ok ? 'push restricted to branches: [main]' : 'push trigger is not restricted to branches: [main]');
  }

  // P2
  if (!pushBlock) {
    add('P2', true, 'no push trigger');
  } else {
    const pathsBlock = blockAfter(pushBlock, /^\s+paths:\s*$/);
    const paths = pathsBlock ? listItems(pathsBlock) : null;
    let ok = false;
    let detail;
    if (!paths) {
      detail = 'push trigger has no paths filter (the ledger PR merge would re-run the workflow)';
    } else if (paths.includes(LEDGER)) {
      detail = `push paths still includes ${LEDGER}`;
    } else if (!paths.includes('!' + LEDGER)) {
      detail = `push paths does not explicitly exclude ${LEDGER}`;
    } else {
      ok = true;
      detail = `push paths excludes ${LEDGER}`;
    }
    add('P2', ok, detail);
  }

  // P3
  const bad = [];
  let branchOk = false;
  lines.forEach((l, i) => {
    if (l.trim().startsWith('#')) return;
    const bm = l.match(/^\s*BRANCH=["']?([^"'\s]+)["']?\s*$/);
    if (bm) {
      if (bm[1] === LEDGER_BRANCH) branchOk = true;
      else bad.push(`L${i + 1}: BRANCH is "${bm[1]}", expected ${LEDGER_BRANCH}`);
    }
    if (/git\s+push\b/.test(l)) {
      if (!/origin\s+"?\$\{?BRANCH\}?"?/.test(l)) bad.push(`L${i + 1}: git push not limited to $BRANCH`);
      if (/\bmain\b/.test(l)) bad.push(`L${i + 1}: git push to main`);
    }
    if (/gh\s+pr\s+merge\b|--auto\b|enablePullRequestAutoMerge/.test(l)) bad.push(`L${i + 1}: auto-merge`);
  });
  const hasPush = lines.some((l) => !l.trim().startsWith('#') && /git\s+push\b/.test(l));
  if (hasPush && !branchOk) bad.push(`no BRANCH=${LEDGER_BRANCH} assignment for the push`);
  add('P3', bad.length === 0, bad.length ? bad.join('; ') : `writes only to ${LEDGER_BRANCH}, no push to main, no auto-merge`);

  // P4
  const topPerm = blockAfter(lines, /^permissions:\s*$/);
  const ok4 = !!topPerm && topPerm.some((l) => /^\s+contents:\s*read\s*$/.test(l)) && !topPerm.some((l) => /:\s*write\s*$/.test(l));
  add('P4', ok4, ok4 ? 'workflow-level permissions are contents: read' : 'workflow-level permissions are not read-only');

  // P5
  const ungated = [];
  for (const c of stepChunks(lines)) {
    const code = c.lines.filter((l) => !l.trim().startsWith('#')).join('\n');
    if (!/git\s+push\b|gh\s+pr\s+create\b/.test(code)) continue;
    const gated = /if:\s*github\.event_name\s*==\s*'push'\s*&&\s*github\.ref\s*==\s*'refs\/heads\/main'/.test(code);
    if (!gated) ungated.push(`L${c.start}`);
  }
  add('P5', ungated.length === 0, ungated.length ? `write step not gated to main pushes: ${ungated.join(', ')}` : 'write steps run only on main push events');

  return results;
}

function selfTest() {
  const good = fs.readFileSync(DEFAULT_WF, 'utf8');
  const cases = [];
  const t = (name, text, id, expectOk) => {
    const r = checkWorkflow(text).find((x) => x.id === id);
    cases.push({ name, pass: !!r && r.ok === expectOk });
  };
  for (const id of ['P1', 'P2', 'P3', 'P4', 'P5']) t(`${id} passes on current workflow`, good, id, true);

  const mut = (name, from, to, id) => {
    const text = good.replace(from, to);
    cases.push({ name: `${name} (mutation applied)`, pass: text !== good });
    t(name, text, id, false);
  };
  mut('P1 catches push on all branches', /branches:\s*\[main\]/, 'branches: [main, "**"]', 'P1');
  mut('P2 catches ledger back in push paths', /- '!docs\/metrics\/bundle-history\.json'/, "- 'docs/metrics/bundle-history.json'", 'P2');
  mut('P2 catches missing ledger exclusion', /\n\s*- '!docs\/metrics\/bundle-history\.json'/, '', 'P2');
  mut('P3 catches bare git push', /git push -u origin "\$BRANCH" --force/, 'git push', 'P3');
  mut('P3 catches push to main', /git push -u origin "\$BRANCH" --force/, 'git push origin HEAD:main', 'P3');
  mut('P3 catches wrong branch name', /BRANCH="ci\/bundle-history"/, 'BRANCH="main"', 'P3');
  mut('P3 catches auto-merge', /echo "ledger PR already open/, 'gh pr merge --auto --squash "$BRANCH"\n            echo "ledger PR already open', 'P3');
  mut('P4 catches workflow-level contents: write', /^permissions:\n  contents: read/m, 'permissions:\n  contents: write', 'P4');
  mut('P5 catches ungated write step', /(- name: Open or update ledger PR[^\n]*\n)\s*if:[^\n]*\n/, '$1', 'P5');

  let fails = 0;
  for (const c of cases) {
    console.log(`  ${c.pass ? 'ok  ' : 'FAIL'} ${c.name}`);
    if (!c.pass) fails++;
  }
  console.log(`perf-ledger-guard self-test: ${cases.length - fails}/${cases.length} passed`);
  return fails === 0 ? 0 : 1;
}

function main(argv) {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE);
    return 0;
  }
  let file = DEFAULT_WF;
  let self = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--self-test') { self = true; continue; }
    if (a === '--file') {
      const v = argv[i + 1];
      if (!v || v.startsWith('--')) { console.error('perf-ledger-guard: --file needs a value (see --help)'); return 2; }
      file = path.resolve(v); i++; continue;
    }
    if (a.startsWith('--file=')) {
      const v = a.slice(7);
      if (!v) { console.error('perf-ledger-guard: --file needs a value (see --help)'); return 2; }
      file = path.resolve(v); continue;
    }
    console.error(`perf-ledger-guard: unknown argument "${a}" (see --help)`);
    return 2;
  }
  if (self) return selfTest();
  if (!fs.existsSync(file)) {
    console.error(`perf-ledger-guard: workflow not found: ${file}`);
    return 2;
  }
  const results = checkWorkflow(fs.readFileSync(file, 'utf8'));
  let fails = 0;
  for (const r of results) {
    console.log(`  ${r.ok ? 'ok  ' : 'FAIL'} ${r.id} ${r.detail}`);
    if (!r.ok) fails++;
  }
  console.log(`perf-ledger-guard: ${results.length - fails}/${results.length} guards passed (${path.relative(ROOT, file)})`);
  return fails ? 1 : 0;
}

process.exit(main(process.argv.slice(2)));
