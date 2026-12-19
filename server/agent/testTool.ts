import {
  DEFAULT_COMMAND_OUTPUT_CAP_BYTES,
  DETACHED_PROCESS_WARNING,
  buildMinimalCommandEnv,
  describeProcessTreeTermination,
  resolveRunnableCommand,
  runBoundedProcess,
} from './processSecurity.js';
import {
  MAX_COMMAND_TIMEOUT_MS,
  UNTRUSTED_COMMAND_OUTPUT_NOTICE,
  formatCommandPreviewText,
  resolvePackageScriptPreviews,
  resolveValidatedCommandCwd,
  validateExecuteCommandArgs,
} from './commandTool.js';
import {
  throwIfToolAborted,
  type CommandPreviewMetadata,
  type PackageScriptPreview,
  type RegisteredTool,
} from './toolRegistry.js';

export const DEFAULT_TEST_COMMAND_TIMEOUT_MS = 120_000;

export interface ParsedTestSummary {
  parsed: boolean;
  format?: 'node_test_tap' | 'jest_vitest' | 'pytest' | 'go_test' | 'cargo_test';
  total?: number;
  passed?: number;
  failed?: number;
  skipped?: number;
  cancelled?: number;
  todo?: number;
  note: string;
}

function extractSingleInt(text: string, regex: RegExp): { count: number; value?: number } {
  const globalRe = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : regex.flags + 'g');
  const matches = Array.from(text.matchAll(globalRe));
  if (matches.length !== 1) {
    return { count: matches.length };
  }
  const n = Number(matches[0][1]);
  return Number.isInteger(n) && n >= 0 ? { count: 1, value: n } : { count: 0 };
}

/**
 * Parses test counts ONLY when a recognized structured summary appears unambiguously once
 * and its counts are internally consistent. Never affects pass/fail status (which depends
 * strictly on exit code and timeout state).
 */
export function parseTestSummary(stdout: string, stderr: string = ''): ParsedTestSummary {
  const combined = `${stdout || ''}\n${stderr || ''}`;
  const candidates: ParsedTestSummary[] = [];

  // 1. Node.js node:test TAP (#) or spec (ℹ) summary
  const tapTests = extractSingleInt(combined, /^(?:#|ℹ) tests (\d+)\s*$/gm);
  const tapPass = extractSingleInt(combined, /^(?:#|ℹ) pass (\d+)\s*$/gm);
  const tapFail = extractSingleInt(combined, /^(?:#|ℹ) fail (\d+)\s*$/gm);
  const tapCancelled = extractSingleInt(combined, /^(?:#|ℹ) cancelled (\d+)\s*$/gm);
  const tapSkipped = extractSingleInt(combined, /^(?:#|ℹ) skipped (\d+)\s*$/gm);
  const tapTodo = extractSingleInt(combined, /^(?:#|ℹ) todo (\d+)\s*$/gm);

  const anyTapField =
    tapTests.count > 0 || tapPass.count > 0 || tapFail.count > 0;
  if (anyTapField) {
    if (
      tapTests.count === 1 &&
      tapPass.count === 1 &&
      tapFail.count === 1 &&
      tapCancelled.count <= 1 &&
      tapSkipped.count <= 1 &&
      tapTodo.count <= 1
    ) {
      const total = tapTests.value!;
      const passed = tapPass.value!;
      const failed = tapFail.value!;
      const cancelled = tapCancelled.value ?? 0;
      const skipped = tapSkipped.value ?? 0;
      const todo = tapTodo.value ?? 0;
      if (passed + failed + cancelled + skipped + todo === total) {
        candidates.push({
          parsed: true,
          format: 'node_test_tap',
          total,
          passed,
          failed,
          skipped,
          cancelled,
          todo,
          note: 'Parsed unambiguous node:test TAP summary counts (pass/fail status still follows exitCode and timeout state).',
        });
      }
    } else {
      return {
        parsed: false,
        note: 'Multiple or incomplete node:test TAP summary blocks detected; counts omitted as ambiguous.',
      };
    }
  }

  // 2. Jest / Vitest summary lines (must appear exactly once)
  const jvMatches = Array.from(
    combined.matchAll(/^[ \t]*Tests:?\s+((?:\d+\s+(?:passed|failed|skipped|todo|total)(?:\s*\(\d+\))?,?\s*)+)\s*$/gim)
  );
  if (jvMatches.length > 1) {
    return {
      parsed: false,
      note: 'Multiple Jest/Vitest test summary lines detected; counts omitted as ambiguous.',
    };
  }
  if (jvMatches.length === 1) {
    const line = jvMatches[0][1];
    const p = /(\d+)\s+passed/i.exec(line);
    const f = /(\d+)\s+failed/i.exec(line);
    const s = /(\d+)\s+skipped/i.exec(line);
    const td = /(\d+)\s+todo/i.exec(line);
    const tot = /(\d+)\s+total/i.exec(line) || /\((\d+)\)/.exec(line);
    const passed = p ? Number(p[1]) : 0;
    const failed = f ? Number(f[1]) : 0;
    const skipped = s ? Number(s[1]) : 0;
    const todo = td ? Number(td[1]) : 0;
    const total = tot ? Number(tot[1]) : passed + failed + skipped + todo;
    if (passed + failed + skipped + todo === total && (p || f || s || tot)) {
      candidates.push({
        parsed: true,
        format: 'jest_vitest',
        total,
        passed,
        failed,
        skipped,
        todo,
        note: 'Parsed unambiguous Jest/Vitest summary counts (pass/fail status still follows exitCode and timeout state).',
      });
    }
  }

  // 2b. Jest / Vitest explicit "No tests found" output (e.g. with --passWithNoTests or non-matching filter)
  if (candidates.length === 0 && /^No tests found\b/im.test(combined)) {
    candidates.push({
      parsed: true,
      format: 'jest_vitest',
      total: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
      note: 'Parsed unambiguous Jest/Vitest zero-test output ("No tests found").',
    });
  }

  // 3. Pytest final summary line (must appear exactly once)
  const pyNoTestsMatches = Array.from(
    combined.matchAll(/^=+\s+no tests ran in\s+[\d.]+s\s*=+\s*$/gim)
  );
  const pyMatches = Array.from(
    combined.matchAll(
      /^=+\s+((?:\d+\s+(?:passed|failed|skipped|error|errors|xfailed|xpassed|deselected),?\s*)+)in\s+[\d.]+s\s*=+\s*$/gim
    )
  );
  if (pyMatches.length + pyNoTestsMatches.length > 1) {
    return {
      parsed: false,
      note: 'Multiple pytest summary lines detected; counts omitted as ambiguous.',
    };
  }
  if (pyNoTestsMatches.length === 1) {
    candidates.push({
      parsed: true,
      format: 'pytest',
      total: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
      note: 'Parsed unambiguous pytest zero-test summary ("no tests ran").',
    });
  } else if (pyMatches.length === 1) {
    const line = pyMatches[0][1];
    const p = /(\d+)\s+passed/i.exec(line);
    const f = /(\d+)\s+failed/i.exec(line);
    const e = /(\d+)\s+errors?/i.exec(line);
    const s = /(\d+)\s+skipped/i.exec(line);
    const d = /(\d+)\s+deselected/i.exec(line);
    const passed = p ? Number(p[1]) : 0;
    const failed = (f ? Number(f[1]) : 0) + (e ? Number(e[1]) : 0);
    const skipped = s ? Number(s[1]) : 0;
    // Deselected tests (e.g. from -k filter) did not execute, so exclude them from total.
    const total = passed + failed + skipped;
    if (p || f || e || s || d) {
      candidates.push({
        parsed: true,
        format: 'pytest',
        total,
        passed,
        failed,
        skipped,
        note: 'Parsed unambiguous pytest summary counts (pass/fail status still follows exitCode and timeout state).',
      });
    }
  }

  // 4. Go test explicit zero-test warning (e.g. `go test -run NoMatch`)
  const goNoTestsMatches = Array.from(
    combined.matchAll(/^testing:\s+warning:\s+no tests to run\s*$/gim)
  );
  if (goNoTestsMatches.length > 1) {
    return {
      parsed: false,
      note: 'Multiple go test zero-test warnings detected; counts omitted as ambiguous.',
    };
  }
  if (goNoTestsMatches.length === 1) {
    candidates.push({
      parsed: true,
      format: 'go_test',
      total: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
      note: 'Parsed unambiguous go test zero-test warning ("testing: warning: no tests to run").',
    });
  }

  // 5. Cargo test summary line (must appear exactly once)
  const cargoMatches = Array.from(
    combined.matchAll(
      /^test result:\s+(?:ok|FAILED)\.\s+(\d+)\s+passed;\s+(\d+)\s+failed;\s+(\d+)\s+ignored;\s+(\d+)\s+measured;\s+(\d+)\s+filtered out\b/gim
    )
  );
  if (cargoMatches.length > 1) {
    return {
      parsed: false,
      note: 'Multiple cargo test summary lines detected; counts omitted as ambiguous.',
    };
  }
  if (cargoMatches.length === 1) {
    const passed = Number(cargoMatches[0][1]);
    const failed = Number(cargoMatches[0][2]);
    // Ignored and filtered-out tests did not execute.
    const total = passed + failed;
    candidates.push({
      parsed: true,
      format: 'cargo_test',
      total,
      passed,
      failed,
      skipped: Number(cargoMatches[0][3]),
      note: 'Parsed unambiguous cargo test summary counts (pass/fail status still follows exitCode and timeout state).',
    });
  }

  if (candidates.length === 1) {
    return candidates[0];
  }
  if (candidates.length > 1) {
    return {
      parsed: false,
      note: 'Conflicting test summary formats detected in output; counts omitted as ambiguous.',
    };
  }
  return {
    parsed: false,
    note: 'No unambiguous structured test summary found in output; rely on exitCode and timeout state.',
  };
}

export interface TestRunnerClassification {
  recognized: boolean;
  runner?: string;
  reason: string;
}

const NODE_VALUE_FLAGS = new Set([
  '--import',
  '-r',
  '--require',
  '--loader',
  '--experimental-loader',
  '--env-file',
  '--env-file-if-exists',
  '--conditions',
  '-C',
  '--input-type',
  '--test-name-pattern',
  '--test-skip-pattern',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-concurrency',
  '--test-shard',
  '--test-timeout',
  '--max-old-space-size',
  '--stack-size',
]);

const NODE_INLINE_EXEC_FLAGS = new Set([
  '-e',
  '--eval',
  '-p',
  '--print',
  '-c',
  '--check',
  '-i',
  '--interactive',
]);

const INFO_ONLY_FLAGS = new Set(['--help', '-h', '--version', '-v', '-V']);

const COMMON_NO_RUN_FLAGS = new Set([
  '--listtests',
  '--list-tests',
  '--list',
  '--collect-only',
  '--collectonly',
  '--co',
  '--no-run',
  '--no-execute',
  '--passwithnotests',
  '--pass-with-no-tests',
  '--dry-run',
  '--dryrun',
  '--showconfig',
  '--show-config',
  '--clearcache',
  '--clear-cache',
  '--init',
  '--fixtures',
  '--markers',
  '--setup-plan',
  '--setup-only',
  '--cache-show',
  '--cache-clear',
]);

const GO_NO_RUN_FLAGS = new Set(['-list', '-c']);

function getFlagName(arg: string): string {
  const eq = arg.indexOf('=');
  return eq === -1 ? arg : arg.slice(0, eq);
}

function findDisqualifyingTestFlag(
  args: string[],
  options?: { allowGoFlags?: boolean }
): string | null {
  for (const raw of args) {
    if (raw === '--') continue;
    if (!raw.startsWith('-') || raw === '-') continue;
    const flag = getFlagName(raw);
    const lower = flag.toLowerCase();
    if (INFO_ONLY_FLAGS.has(flag) || COMMON_NO_RUN_FLAGS.has(lower)) {
      return flag;
    }
    if (options?.allowGoFlags && GO_NO_RUN_FLAGS.has(lower)) {
      return flag;
    }
  }
  return null;
}

function getExecutableBaseName(command: string): string {
  const leaf = command.trim().split(/[\\/]/).pop() ?? command.trim();
  return leaf.toLowerCase().replace(/\.(exe|cmd|bat)$/i, '');
}

/**
 * Splits a package.json script strictly on unquoted `&&` while rejecting shell
 * operators that can hide a failing exit code (`||`, `;`, `|`, single `&`, newline).
 */
function splitStrictAndScript(
  script: string
): { ok: true; segments: string[] } | { ok: false; reason: string } {
  const segments: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < script.length; i++) {
    const ch = script[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      current += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ';') {
      return {
        ok: false,
        reason: "contains shell operator ';' which can hide a failing exit code",
      };
    }
    if (ch === '\n' || ch === '\r') {
      return {
        ok: false,
        reason: 'contains newline command separator which can hide a failing exit code',
      };
    }
    if (ch === '|' && script[i + 1] === '|') {
      return {
        ok: false,
        reason: "contains shell operator '||' which can hide a failing exit code",
      };
    }
    if (ch === '|') {
      return {
        ok: false,
        reason: "contains shell operator '|' which can hide a failing exit code",
      };
    }
    if (ch === '&' && script[i + 1] === '&') {
      const seg = current.trim();
      if (!seg) {
        return {
          ok: false,
          reason: "contains an empty segment around '&&'",
        };
      }
      segments.push(seg);
      current = '';
      i += 1;
      continue;
    }
    if (ch === '&') {
      return {
        ok: false,
        reason: "contains shell operator '&' (backgrounding) which can hide a failing exit code",
      };
    }
    current += ch;
  }

  if (quote) {
    return {
      ok: false,
      reason: 'contains an unclosed quote and cannot be safely verified as a test runner',
    };
  }

  const tail = current.trim();
  if (!tail) {
    return {
      ok: false,
      reason:
        segments.length > 0
          ? "contains a trailing '&&' with an empty segment"
          : 'script command is empty',
    };
  }
  segments.push(tail);
  return { ok: true, segments };
}

function tokenizeShellSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  let escaped = false;
  let hasToken = false;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (escaped) {
      current += ch;
      escaped = false;
      hasToken = true;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      hasToken = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) {
    tokens.push(current);
  }
  return tokens;
}

function classifyDirectRunner(
  command: string,
  args: string[],
  allowTsxInScript: boolean
): TestRunnerClassification {
  const base = getExecutableBaseName(command);

  if (base === 'node' || (allowTsxInScript && base === 'tsx')) {
    let hasTestFlag = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '--') break;
      if (
        NODE_INLINE_EXEC_FLAGS.has(a) ||
        a.startsWith('--eval=') ||
        a.startsWith('--print=')
      ) {
        return {
          recognized: false,
          reason: `'${base}' inline/eval flag '${a}' is not a recognised test-runner invocation.`,
        };
      }
      if (INFO_ONLY_FLAGS.has(a)) {
        return {
          recognized: false,
          reason: `'${base} ${a}' does not execute tests.`,
        };
      }
      if (a === '--test') {
        hasTestFlag = true;
        continue;
      }
      if (NODE_VALUE_FLAGS.has(a)) {
        i += 1;
        continue;
      }
      if (!a.startsWith('-')) {
        // First positional script file reached; later flags belong to the script, not the runtime.
        break;
      }
    }
    if (hasTestFlag) {
      const badFlag = findDisqualifyingTestFlag(args);
      if (badFlag) {
        return {
          recognized: false,
          reason: `'${base}' with flag '${badFlag}' runs no tests or bypasses zero-test failure.`,
        };
      }
      return {
        recognized: true,
        runner: `${base} --test`,
        reason: `Recognised test runner '${base} --test'.`,
      };
    }
    return {
      recognized: false,
      reason: `'${base}' without '--test' is not a recognised test-runner invocation.`,
    };
  }

  if (base === 'vitest' || base === 'jest' || base === 'pytest' || base === 'py.test') {
    const label = base === 'py.test' ? 'pytest' : base;
    if (base === 'vitest' && (args[0] === 'list' || args[0] === 'init')) {
      return {
        recognized: false,
        reason: `'vitest ${args[0]}' does not execute tests.`,
      };
    }
    const badFlag = findDisqualifyingTestFlag(args);
    if (badFlag) {
      return {
        recognized: false,
        reason: `'${label}' with flag '${badFlag}' runs no tests or bypasses zero-test failure.`,
      };
    }
    return {
      recognized: true,
      runner: label,
      reason: `Recognised test runner '${label}'.`,
    };
  }

  if (base === 'go') {
    const first = args[0];
    if (first === 'test') {
      const badFlag = findDisqualifyingTestFlag(args.slice(1), { allowGoFlags: true });
      if (badFlag) {
        return {
          recognized: false,
          reason: `'go test' with flag '${badFlag}' runs no tests or bypasses zero-test failure.`,
        };
      }
      return {
        recognized: true,
        runner: 'go test',
        reason: "Recognised test runner 'go test'.",
      };
    }
    return {
      recognized: false,
      reason: "'go' invocation without 'test' subcommand is not a recognised test runner.",
    };
  }

  if (base === 'cargo') {
    const idx = args[0]?.startsWith('+') ? 1 : 0;
    if (args[idx] === 'test') {
      const badFlag = findDisqualifyingTestFlag(args.slice(idx + 1));
      if (badFlag) {
        return {
          recognized: false,
          reason: `'cargo test' with flag '${badFlag}' runs no tests or bypasses zero-test failure.`,
        };
      }
      return {
        recognized: true,
        runner: 'cargo test',
        reason: "Recognised test runner 'cargo test'.",
      };
    }
    return {
      recognized: false,
      reason: "'cargo' invocation without 'test' subcommand is not a recognised test runner.",
    };
  }

  return {
    recognized: false,
    reason: `'${command}' is not a recognised test runner (accepted: node --test, npm/pnpm/yarn test or a package script invoking a known runner, vitest, jest, pytest, go test, cargo test).`,
  };
}

function analyzePackageScript(scriptText: string): TestRunnerClassification {
  const split = splitStrictAndScript(scriptText);
  if (!split.ok) {
    return {
      recognized: false,
      reason: `Package script ${split.reason}.`,
    };
  }

  const matchedRunners: string[] = [];
  for (const segment of split.segments) {
    let tokens = tokenizeShellSegment(segment);
    if (tokens.length === 0) {
      return {
        recognized: false,
        reason: 'Package script contains an empty command segment.',
      };
    }

    // Strip leading POSIX env assignments (e.g. NODE_ENV=test)
    while (tokens.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) {
      tokens = tokens.slice(1);
    }
    if (tokens.length === 0) {
      return {
        recognized: false,
        reason: `Package script segment '${segment}' sets environment variables without invoking a recognised test runner.`,
      };
    }

    // Strip cross-env wrapper and its KEY=VALUE pairs
    if (getExecutableBaseName(tokens[0]) === 'cross-env') {
      tokens = tokens.slice(1);
      while (tokens.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) {
        tokens = tokens.slice(1);
      }
      if (tokens.length === 0) {
        return {
          recognized: false,
          reason: `Package script segment '${segment}' does not invoke a recognised test runner.`,
        };
      }
    }

    const rawCmdBase = getExecutableBaseName(tokens[0]);
    if (rawCmdBase === 'true' || (rawCmdBase === 'exit' && (tokens[1] === undefined || tokens[1] === '0'))) {
      return {
        recognized: false,
        reason: `Package script contains '${segment}', which can hide a failing exit code.`,
      };
    }

    // Strip safe package-runner prefixes (never allow -c/--call shell wrappers)
    const firstBase = rawCmdBase;
    if (firstBase === 'npx' || firstBase === 'pnpx') {
      tokens = tokens.slice(1);
      let blocked = false;
      while (tokens.length > 0 && tokens[0].startsWith('-')) {
        if (tokens[0] === '-c' || tokens[0] === '--call' || tokens[0].startsWith('--call=')) {
          blocked = true;
          break;
        }
        const flag = tokens[0];
        tokens = tokens.slice(1);
        if (flag === '--') break;
      }
      if (blocked || tokens.length === 0) {
        return {
          recognized: false,
          reason: `Package script segment '${segment}' uses an unsupported wrapper form or invokes no test runner.`,
        };
      }
    } else if (
      (firstBase === 'npm' || firstBase === 'pnpm' || firstBase === 'yarn') &&
      (tokens[1] === 'exec' || tokens[1] === 'dlx' || tokens[1] === 'x')
    ) {
      tokens = tokens.slice(2);
      let blocked = false;
      while (tokens.length > 0 && tokens[0].startsWith('-')) {
        if (tokens[0] === '-c' || tokens[0] === '--call' || tokens[0].startsWith('--call=')) {
          blocked = true;
          break;
        }
        const flag = tokens[0];
        tokens = tokens.slice(1);
        if (flag === '--') break;
      }
      if (blocked || tokens.length === 0) {
        return {
          recognized: false,
          reason: `Package script segment '${segment}' uses an unsupported wrapper form or invokes no test runner.`,
        };
      }
    }

    const cmdBase = getExecutableBaseName(tokens[0]);
    if (cmdBase === 'true' || (cmdBase === 'exit' && (tokens[1] === undefined || tokens[1] === '0'))) {
      return {
        recognized: false,
        reason: `Package script contains '${segment}', which can hide a failing exit code.`,
      };
    }

    // Allow nested `npm test` / `pnpm test` / `yarn test` inside && chains (still checking no-run flags)
    if (cmdBase === 'npm' || cmdBase === 'pnpm' || cmdBase === 'yarn') {
      const subArgs = tokens.slice(1).filter((t) => !t.startsWith('-'));
      const isNestedTest =
        subArgs[0] === 'test' ||
        (cmdBase === 'npm' && (subArgs[0] === 't' || subArgs[0] === 'tst'));
      if (isNestedTest) {
        const badFlag = findDisqualifyingTestFlag(tokens.slice(1));
        if (badFlag) {
          return {
            recognized: false,
            reason: `Package script segment '${segment}' passes flag '${badFlag}', which runs no tests or bypasses zero-test failure.`,
          };
        }
        matchedRunners.push(`${cmdBase} test`);
        continue;
      }
      return {
        recognized: false,
        reason: `Every '&&' part of a package script must be a recognised test runner; '${segment}' is not.`,
      };
    }

    const direct = classifyDirectRunner(tokens[0], tokens.slice(1), true);
    if (!direct.recognized || !direct.runner) {
      return {
        recognized: false,
        reason:
          split.segments.length > 1
            ? `Every '&&' part of a package script must be a recognised test runner; rejected '${segment}': ${direct.reason}`
            : direct.reason,
      };
    }
    matchedRunners.push(direct.runner);
  }

  if (matchedRunners.length === 0) {
    return {
      recognized: false,
      reason: 'Package script does not invoke a recognised test runner.',
    };
  }

  return {
    recognized: true,
    runner: matchedRunners.join(' && '),
    reason: `Recognised package script invoking '${matchedRunners.join(' && ')}'.`,
  };
}

/**
 * Classifies whether a run_tests invocation is a recognised test runner eligible
 * to count as test verification. Unrecognised commands may still execute after approval,
 * but must not be counted as verification or presented as passing tests.
 */
export function classifyTestRunnerInvocation(
  command: string,
  args: string[],
  packageScripts?: PackageScriptPreview[]
): TestRunnerClassification {
  const base = getExecutableBaseName(command);

  if (base === 'npm' || base === 'pnpm' || base === 'yarn') {
    const badFlag = findDisqualifyingTestFlag(args, { allowGoFlags: false });
    if (badFlag) {
      return {
        recognized: false,
        reason: `'${base}' invocation passes flag '${badFlag}', which runs no tests or bypasses zero-test failure.`,
      };
    }

    const nonFlagArgs: string[] = [];
    for (const a of args) {
      if (a === '--') break;
      if (a.startsWith('-')) continue;
      nonFlagArgs.push(a);
    }
    const first = nonFlagArgs[0];
    const isTestSubcommand =
      first === 'test' || (base === 'npm' && (first === 't' || first === 'tst'));
    const mainScript = packageScripts?.find((s) => s.phase === 'main');

    if (mainScript) {
      const analysis = analyzePackageScript(mainScript.command);
      if (analysis.recognized && analysis.runner) {
        return {
          recognized: true,
          runner: `${base} ${mainScript.name} -> ${analysis.runner}`,
          reason: `Recognised package script '${mainScript.name}' invoking '${analysis.runner}'.`,
        };
      }
      const preview =
        mainScript.command.length > 100
          ? `${mainScript.command.slice(0, 100)}...`
          : mainScript.command;
      return {
        recognized: false,
        reason: `Package script '${mainScript.name}' (${JSON.stringify(preview)}) is not counted: ${analysis.reason}`,
      };
    }

    if (isTestSubcommand) {
      return {
        recognized: true,
        runner: `${base} test`,
        reason: `Recognised package manager test command '${base} test' (no package.json script text resolved).`,
      };
    }

    return {
      recognized: false,
      reason: `'${base}' invocation without 'test' or a resolved package script invoking a recognised test runner.`,
    };
  }

  return classifyDirectRunner(command, args, false);
}

export function createRunTestsTool(): RegisteredTool<{
  command: string;
  args: string[];
  cwd: string;
  timeoutMs: number;
}> {
  return {
    name: 'run_tests',
    description:
      'Executes a test command inside the workspace under the exact same approval, minimal environment, executable resolution, output-cap, timeout, and recovery rules as execute_command. Only recognised test-runner invocations with exit code 0, no timeout/cancel, and non-zero/unambiguous test counts (or unparsed summary) count as test verification.',
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'Test executable name on PATH (excluding workspace/cwd) or absolute path outside workspace.',
        },
        args: {
          type: 'array',
          items: { type: 'string' },
          description: 'Literal argument strings passed directly without shell interpretation.',
        },
        cwd: {
          type: 'string',
          description: 'Relative working directory inside the workspace (defaults to ".").',
        },
        timeoutMs: {
          type: 'integer',
          description: `Timeout in milliseconds (default ${DEFAULT_TEST_COMMAND_TIMEOUT_MS}, max ${MAX_COMMAND_TIMEOUT_MS}).`,
        },
      },
      required: ['command'],
    },
    permissionLevel: 'execute',
    isMutating: true,
    timeoutMs: MAX_COMMAND_TIMEOUT_MS + 5_000,
    abortDrainGraceMs: 5_000,
    maxOutputChars: 140_000,
    validateArgs: (raw) => validateExecuteCommandArgs(raw, 'run_tests', DEFAULT_TEST_COMMAND_TIMEOUT_MS),
    describeAction(args, ctx) {
      const { resolvedCwd, relCwd } = resolveValidatedCommandCwd(ctx.sandbox, args.cwd);
      const minimalEnv = buildMinimalCommandEnv();
      const resolved = resolveRunnableCommand(args.command, args.args, {
        minimalEnv,
        workspaceRoot: ctx.sandbox.getRootPath(),
        cwd: resolvedCwd,
      });

      const pkgInfo = resolvePackageScriptPreviews(ctx.sandbox, relCwd, args.command, args.args);
      const runnerCheck = classifyTestRunnerInvocation(args.command, args.args, pkgInfo.packageScripts);
      const preview: CommandPreviewMetadata = {
        command: args.command,
        args: [...args.args],
        resolvedExecutablePath: resolved.resolvedExecutablePath,
        ...(resolved.resolvedEntryScriptPath
          ? { resolvedEntryScriptPath: resolved.resolvedEntryScriptPath }
          : {}),
        ...(resolved.resolvedShimPath ? { resolvedShimPath: resolved.resolvedShimPath } : {}),
        cwd: resolvedCwd,
        env: minimalEnv,
        timeoutMs: args.timeoutMs,
        maxOutputBytes: DEFAULT_COMMAND_OUTPUT_CAP_BYTES,
        ...(pkgInfo.packageScripts ? { packageScripts: pkgInfo.packageScripts } : {}),
        ...(pkgInfo.packageScriptNote ? { packageScriptNote: pkgInfo.packageScriptNote } : {}),
        ...(resolved.isWindowsScriptShim ? { isWindowsScriptShim: true } : {}),
      };
      const verificationPreviewLine = runnerCheck.recognized
        ? `Test verification: eligible (${runnerCheck.runner}; must exit 0 without timeout/cancel and not report 0 tests).`
        : `Test verification: NOT counted as test verification (${runnerCheck.reason}).`;
      const text = `${formatCommandPreviewText(preview)}\n${verificationPreviewLine}`;
      const bytes = Buffer.byteLength(text, 'utf8');

      return {
        targetFile: relCwd,
        intendedAction: `Run tests: ${args.command}${args.args.length > 0 ? ` ${JSON.stringify(args.args)}` : ''}`,
        proposedChanges: text,
        diffMetadata: {
          format: 'command',
          isFullDiff: true,
          redacted: false,
          truncated: false,
          originalBytes: bytes,
          displayedBytes: bytes,
          beforeBytes: 0,
          afterBytes: 0,
          commandPreview: preview,
        },
      };
    },
    async execute(args, ctx) {
      throwIfToolAborted(ctx.abortSignal, true);
      const { resolvedCwd, relCwd } = resolveValidatedCommandCwd(ctx.sandbox, args.cwd);
      const minimalEnv = buildMinimalCommandEnv();
      const resolved = resolveRunnableCommand(args.command, args.args, {
        minimalEnv,
        workspaceRoot: ctx.sandbox.getRootPath(),
        cwd: resolvedCwd,
      });

      const effectiveTimeoutMs = Math.max(10, ctx.timeoutOverrideMs ?? args.timeoutMs);

      ctx.recordCommandInfo?.({
        command: args.command,
        args: [...resolved.spawnArgs],
        resolvedExecutablePath: resolved.spawnExecutablePath,
        cwd: resolvedCwd,
      });
      throwIfToolAborted(ctx.abortSignal, true);
      ctx.markMutationStarted?.();

      const runResult = await runBoundedProcess({
        resolvedPath: resolved.spawnExecutablePath,
        args: resolved.spawnArgs,
        cwd: resolvedCwd,
        env: minimalEnv,
        timeoutMs: effectiveTimeoutMs,
        maxOutputBytes: DEFAULT_COMMAND_OUTPUT_CAP_BYTES,
        abortSignal: ctx.abortSignal,
        onSpawn: (pid) => {
          ctx.onProcessSpawned?.(pid);
        },
      });

      if (runResult.spawnError) {
        if (runResult.pid === null) {
          ctx.markRollbackSucceeded?.();
        }
        throw new Error(`Test command spawn failed (${resolved.spawnExecutablePath}): ${runResult.spawnError}`);
      }

      if (runResult.timedOut || runResult.cancelled) {
        const verb = runResult.timedOut ? `timed out after ${effectiveTimeoutMs}ms` : 'was cancelled';
        const terminationSummary = describeProcessTreeTermination(
          runResult.pid,
          runResult.processTreeKilled
        );
        if (runResult.processTreeKilled) {
          ctx.markRollbackSucceeded?.();
          throw new Error(
            `Test run ${verb} (status=${runResult.timedOut ? 'timed_out' : 'cancelled'}, passed=false). ${terminationSummary} Note: earlier side effects before termination are possible.`
          );
        }
        throw new Error(
          `Test run ${verb} (status=${runResult.timedOut ? 'timed_out' : 'cancelled'}, passed=false). ${terminationSummary}`
        );
      }

      ctx.markMutationCommitted?.();

      // Resolve package script metadata and classify whether this invocation is a recognised test runner.
      const pkgInfo = resolvePackageScriptPreviews(ctx.sandbox, relCwd, args.command, args.args);
      const runner = classifyTestRunnerInvocation(args.command, args.args, pkgInfo.packageScripts);

      // Pass/fail is determined strictly from exit code and timeout state, never from output text.
      // Unrecognised commands and unambiguous zero-test summaries are never counted as passing verification.
      const summary = parseTestSummary(runResult.stdout, runResult.stderr);
      const zeroTestsDetected = summary.parsed === true && summary.total === 0;
      const commandSucceeded = runResult.exitCode === 0;
      const countedAsTestVerification =
        commandSucceeded && runner.recognized && !zeroTestsDetected;

      let status: 'passed' | 'failed' | 'not_counted';
      let verificationNote: string;
      if (!runner.recognized) {
        status = commandSucceeded ? 'not_counted' : 'failed';
        verificationNote = `Not counted as test verification: ${runner.reason} Its output is not presented as passing tests.`;
      } else if (!commandSucceeded) {
        status = 'failed';
        verificationNote = `Test runner exited with code ${runResult.exitCode}; failed and not counted as passing verification.`;
      } else if (zeroTestsDetected) {
        status = 'not_counted';
        verificationNote =
          'Not counted as test verification: unambiguous test summary reported 0 tests run. Its output is not presented as passing tests.';
      } else {
        status = 'passed';
        verificationNote = `Counted as test verification (${runner.runner}, exitCode=0, no timeout/cancel).`;
      }

      return {
        untrustedOutput: true,
        notice: UNTRUSTED_COMMAND_OUTPUT_NOTICE,
        detachedProcessWarning: DETACHED_PROCESS_WARNING,
        status,
        passed: countedAsTestVerification,
        countedAsTestVerification,
        zeroTestsDetected,
        runner,
        verificationNote,
        basis: 'exit_code_and_timeout_state',
        summary,
        command: args.command,
        args: args.args,
        resolvedExecutablePath: resolved.spawnExecutablePath,
        ...(resolved.resolvedEntryScriptPath
          ? { resolvedEntryScriptPath: resolved.resolvedEntryScriptPath }
          : {}),
        ...(resolved.resolvedShimPath ? { resolvedShimPath: resolved.resolvedShimPath } : {}),
        cwd: relCwd,
        pid: runResult.pid,
        exitCode: runResult.exitCode,
        signal: runResult.signal,
        timedOut: false,
        cancelled: false,
        processTreeKilled: runResult.processTreeKilled,
        durationMs: runResult.durationMs,
        stdout: runResult.stdout,
        stderr: runResult.stderr,
        stdoutBytesRead: runResult.stdoutBytesRead,
        stderrBytesRead: runResult.stderrBytesRead,
        stdoutTruncated: runResult.stdoutTruncated,
        stderrTruncated: runResult.stderrTruncated,
      };
    },
  };
}
