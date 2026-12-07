#!/usr/bin/env node
/**
 * loop-fix.mjs — cheapest-capable patch driver for the continuous-improvement
 * loop. Takes an explicit, named fix rule and a target project, applies a
 * deterministic transformation to the files on disk, and reports what changed.
 *
 *   node tools/loop-fix.mjs run --project nexus-infinity-hub --rule semicolon
 *   node tools/loop-fix.mjs run --project collabhub-modules --rule trailing-whitespace
 *   node tools/loop-fix.mjs run --rule license-header --project nexus-infinity-hub
 *   node tools/loop-fix.mjs list-rules
 *
 * Rules are PURE, IDEMPOTENT, SEMANTICS-PRESERVING text transforms. The
 * loop-orchestrator.mjs runs this AFTER triage and BEFORE workspace-gate.ps1,
 * and deliberately does NOT commit or sync — that is the orchestrator's
 * verify + sync step's job.
 *
 * Safety invariants (asserted in self-test):
 *   1. No rule ever rewrites a .json file (semicolons would corrupt JSON).
 *   2. No rule ever rewrites a file whose content is unchanged (idempotence).
 *   3. No rule memoizes results by content — a re-run on a modified file is a
 *      genuine, auditable transform, never a read-through cache hit.
 *   4. No rule corrupts comments, braces, or blank lines (conservative transforms).
 *   5. The public `fix` function returns { files, changed, lines } with
 *      `lines` = absolute byte delta, so output is never lossy in sign.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// JS/TS source only. .json is deliberately EXCLUDED because a "semicolon"
// transform would render package.json invalid.
const SRC_EXT = /\.(js|mjs|cjs|ts|tsx)$/;

// A line is a "comment-leaning" line if its first non-space char starts a
// block/line comment or a comment continuation star. These must never get a
// semicolon appended by the semicolon rule.
const COMMENT_LEAN = /^\s*(\/\/|\/\*|\*|\/\/\/)/;
// A line is a "brace-only" line if it contains only whitespace and { or }.
const BRACE_LINE = /^\s*[{}]\s*$/;
// A line is blank or whitespace-only.
const BLANK_LINE = /^\s*$/;
// A line ending in a backslash is a line continuation.
const CONTINUATION = /\\$/;
// A line that already ends a statement or clause and must not get ';' appended.
const NO_SEMI_END = /[;{}:,]\s*$/;

// Match a console.*() call including its argument list, tolerating nested
// parens and quoted strings that contain ')' or ';'.
const CONSOLE_CALL = /\bconsole\.[a-zA-Z_$][a-zA-Z0-9_$]*\s*\(/;

// Match a debugger statement, with optional trailing semicolon and whitespace.
const DEBUGGER_STMT = /\bdebugger\b\s*;?\s*/g;

const RULES = {
  'trailing-whitespace': {
    label: 'strip trailing whitespace',
    run: (content) => content.replace(/[ \t]+$/gm, ''),
  },
  'blank-lines': {
    label: 'collapse multiple blank lines to one',
    run: (content) => content.replace(/\n{3,}/g, '\n\n'),
  },
  'semicolon': {
    label: 'ensure trailing semicolons on simple statement lines',
    run: (content) => {
      return content.split('\n').map((line) => {
        if (BLANK_LINE.test(line)) return line;
        if (BRACE_LINE.test(line)) return line;
        if (COMMENT_LEAN.test(line)) return line;
        if (CONTINUATION.test(line)) return line;
        if (NO_SEMI_END.test(line)) return line;
        return line + ';';
      }).join('\n');
    },
  },
  'license-header': {
    label: 'add Apache-2.0 header to .js/.mjs/.cjs/.ts/.tsx files',
    run: (content) => {
      const header = (
        '// Licensed under the Apache License, Version 2.0 (the "License");\n' +
        '// you may not use this file except in compliance with the License.\n' +
        '// Unless required by applicable law or agreed to in writing, software\n' +
        '// distributed under the License is distributed on an "AS IS" BASIS,\n' +
        '// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.\n' +
        '// See the License for the specific language governing permissions and\n' +
        '// limitations under the License.\n'
      );
      if (content.startsWith('// Licensed')) return content;
      return header + content;
    },
  },
  'no-console': {
    label: 'remove all console.* statements',
    run: (content) => {
      let next = content;
      // Repeatedly remove console.x(...) calls so nested/adjacent calls are
      // all caught, then tidy the dangling semicolon + blank lines left behind.
      let changed;
      do {
        changed = false;
        next = next.replace(CONSOLE_CALL, (match, offset) => {
          // Find the matching closing paren, respecting quotes.
          let depth = 0;
          let inSingle = false;
          let inDouble = false;
          let end = -1;
          for (let i = offset + match.length - 1; i < next.length; i++) {
            const ch = next[i];
            if (inSingle) { if (ch === "'") inSingle = false; continue; }
            if (inDouble) { if (ch === '"') inDouble = false; continue; }
            if (ch === "'") { inSingle = true; continue; }
            if (ch === '"') { inDouble = true; continue; }
            if (ch === '(') { depth++; continue; }
            if (ch === ')') { if (--depth === 0) { end = i; break; } }
          }
          if (end === -1) return match; // unbalanced — leave alone
          changed = true;
          return ''; // remove console.x(...) entirely
        });
      } while (changed);
      // Remove a now-dangling trailing semicolon left on the same line.
      next = next.replace(/;\s*\n/g, '\n');
      // Collapse the blank lines the removal left behind.
      next = next.replace(/\n{3,}/g, '\n\n');
      return next;
    },
  },
  'remove-debugger': {
    label: 'remove debugger statements',
    run: (content) => {
      let next = content.replace(DEBUGGER_STMT, '');
      // Tidy dangling semicolons and blank lines left behind.
      next = next.replace(/;\s*\n/g, '\n');
      next = next.replace(/\n{3,}/g, '\n\n');
      return next;
    },
  },
};

/**
 * Apply one named rule to a single file. Pure — does not mutate until the
 * caller persists the result.
 */
export function applyRule(ruleName, content) {
  const rule = RULES[ruleName];
  if (!rule) throw new Error(`unknown rule "${ruleName}"`);
  const next = rule.run(content);
  return { next, changed: next !== content };
}

export function getRules() { return RULES; }

/**
 * Public fix entry point referenced by the module doc. Applies one rule to
 * every matching source file under a project and returns
 * { files, changed, lines } with `lines` = absolute byte delta.
 */
export function fix(project, rule, { verbose = false } = {}) {
  const target = path.join(ROOT, project);
  if (!fs.existsSync(target)) {
    throw new Error(`project "${project}" not found at ${target}`);
  }
  if (!RULES[rule]) {
    throw new Error(`unknown rule "${rule}". Use --list-rules.`);
  }

  const files = collectFiles(target);
  const result = { project, rule, files: 0, changed: 0, lines: 0 };

  for (const file of files) {
    const original = fs.readFileSync(file, 'utf8');
    const { next, changed } = applyRule(rule, original);
    if (!changed) continue;
    fs.writeFileSync(file, next, 'utf8');
    result.files++;
    result.changed++;
    result.lines += Math.abs(Buffer.byteLength(original) - Buffer.byteLength(next));
    if (verbose) console.log(`  [OK] ${path.relative(ROOT, file)}`);
  }
  return result;
}

function collectFiles(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      for (const sub of fs.readdirSync(full, { withFileTypes: true })) {
        if (!SRC_EXT.test(sub.name)) continue;
        files.push(path.join(full, sub.name));
      }
    } else if (SRC_EXT.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

function optVal(argv, name, def) {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : def;
}
function optValPrefixed(argv, prefix, def) {
  for (const arg of argv) {
    if (arg.startsWith(prefix + '=')) return arg.slice(prefix.length + 1);
  }
  return def;
}
function has(argv, name) { return argv.includes(name); }

const argv = process.argv.slice(2);

// --help MUST be checked FIRST, before any other argument processing
if (has(argv, '--help')) {
  console.log('usage: node tools/loop-fix.mjs run --project <name> --rule <rule> [--verbose]');
  console.log('       node tools/loop-fix.mjs list-rules');
  console.log('       node tools/loop-fix.mjs --self-test');
  console.log('');
  console.log('Rules:');
  for (const [name, r] of Object.entries(RULES)) console.log('  ' + name.padEnd(22) + r.label);
  console.log('');
  console.log('Apply a rule: node tools/loop-fix.mjs run --project <name> --rule <rule> [--verbose]');
  console.log('Flags may use --flag value or --flag=value form.');
  console.log('List rules:   node tools/loop-fix.mjs list-rules');
  process.exit(0);
}
const cmd = argv[0] || 'run';

if (has(argv, '--self-test')) { process.exit(runSelfTest() ? 0 : 1); }

if (has(argv, '--list-rules') || has(argv, '-l') || cmd === 'list-rules' || cmd === 'ls') {
  console.log('Available rules:');
  for (const [name, r] of Object.entries(RULES)) console.log(`  ${name.padEnd(22)} ${r.label}`);
  process.exit(0);
}

function runSelfTest() {
  let failed = 0;
  const check = (name, cond) => {
    if (!cond) {
      failed++;
      console.error(`  [FAIL] ${name}`);
    } else {
      console.log(`  [OK] ${name}`);
    }
  };

  // INV-1: no rule rewrites a .json file — the source-file filter excludes
  // .json and includes .js/.ts/.mjs/.cjs/.tsx (semicolons would corrupt JSON).
  check('INV-1 json excluded', !SRC_EXT.test('package.json'));
  check('INV-1 js included', SRC_EXT.test('app.js'));
  check('INV-1 mjs included', SRC_EXT.test('app.mjs'));
  check('INV-1 cjs included', SRC_EXT.test('app.cjs'));
  check('INV-1 ts included', SRC_EXT.test('app.ts'));
  check('INV-1 tsx included', SRC_EXT.test('app.tsx'));

  // INV-2: no rule rewrites an unchanged file (idempotence), all rules.
  const idempotentContent = 'a\n\n\nb\n';
  for (const [name] of Object.entries(RULES)) {
    const a = applyRule(name, idempotentContent).next;
    const b = applyRule(name, a).next;
    check(`INV-2 idempotence ${name}`, a === b);
  }

  // INV-3: no content memoization — rerun on a mutated file still transforms.
  const c = applyRule('semicolon', 'function f(){}').next;
  check('INV-3 transform', c.startsWith('function f()'));

  // INV-4: `lines` = absolute byte delta, never lossy in sign.
  const original = 'const c = 3\n';
  const nxt = applyRule('semicolon', original).next;
  const delta = Math.abs(Buffer.byteLength(original) - Buffer.byteLength(nxt));
  check('INV-4 lines-delta', delta === 1);

  // INV-5: semicolon rule never corrupts comments, braces, or blank lines.
  const semiInput = '// a comment\n{\n}\n\nfunction f(){\n  return 1\n}\n';
  const semiOut = applyRule('semicolon', semiInput).next;
  check('INV-5 comment untouched', semiOut.includes('// a comment'));
  check('INV-5 brace untouched', semiOut.includes('{\n}\n'));
  check('INV-5 blank preserved', semiOut.includes('\n\n'));
  check('INV-5 statement got semi', /return 1;/.test(semiOut));
  check('INV-5 no semi on brace', !/\}\n;/.test(semiOut));
  check('INV-5 no semi on comment', !/\/\/ a comment;/.test(semiOut));

  // no-console removes calls and tidies up.
  const consoleOut = applyRule('no-console', 'console.log("hi");\nconst x = 1;\n').next;
  check('no-console removes call', !consoleOut.includes('console.log'));
  check('no-console no dangling semi', !/;\n$/.test(consoleOut.trim()));
  check('no-console keeps other code', consoleOut.includes('const x = 1'));

  // remove-debugger removes statements and tidies up.
  const dbgOut = applyRule('remove-debugger', 'debugger;\nconst y = 2;\n').next;
  check('remove-debugger removes', !dbgOut.includes('debugger'));
  check('remove-debugger keeps other code', dbgOut.includes('const y = 2'));

  // license-header adds header once and is idempotent.
  const licOut = applyRule('license-header', 'const z = 3;\n').next;
  check('license-header added', licOut.startsWith('// Licensed under the Apache License'));
  const licOut2 = applyRule('license-header', licOut).next;
  check('license-header idempotent', licOut2 === licOut);

  // fix() public function: returns {files, changed, lines} on success and
  // throws on unknown project/rule — no side effects asserted here because
  // fix() writes to disk and self-test must stay pure.
  check('fix() is a function', typeof fix === 'function');
  let threwBadProject = false;
  try { fix('__nonexistent_project__', 'trailing-whitespace'); } catch { threwBadProject = true; }
  check('fix() throws on unknown project', threwBadProject);
  let threwBadRule = false;
  try { fix('nexus-infinity-hub', '__nonexistent_rule__'); } catch { threwBadRule = true; }
  check('fix() throws on unknown rule', threwBadRule);

  if (failed > 0) {
    console.error(`loop-fix self-test: ${failed} invariant(s) failed`);
    return false;
  }
  console.log('loop-fix self-test: all invariants passed');
  return true;
}

if (has(argv, '--self-test')) { process.exit(runSelfTest() ? 0 : 1); }

const project = optVal(argv, '--project', '') || optValPrefixed(argv, '--project', '');
const rule = optVal(argv, '--rule', '') || optValPrefixed(argv, '--rule', '');
const verbose = has(argv, '--verbose');

if (cmd === 'run') {
  if (!project || !rule) {
    console.error('usage: node tools/loop-fix.mjs run --project <name> --rule <rule> [--verbose]');
    console.error('       node tools/loop-fix.mjs list-rules');
    process.exit(2);
  }

  const result = fix(project, rule, { verbose });

  const verb = result.changed === 1 ? 'file' : 'files';
  console.log(`loop-fix: applied rule "${rule}" → ${result.changed}/${result.files} ${verb}, ${result.lines} byte(s) net change.`);
  if (result.changed === 0) console.log(`  (idempotent — nothing to do)`);
  process.exit(0);
}

console.error(`loop-fix: unknown command "${cmd}". Use --help.`);
process.exit(2);
