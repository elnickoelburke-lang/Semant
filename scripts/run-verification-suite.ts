import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {
  PENDING_PHYSICAL_HARDWARE_TESTS,
  VERIFICATION_CONTRACT_VERSION,
  VERIFICATION_REPORT_SCHEMA_VERSION,
  redactSensitiveText,
  renderVerificationMarkdown,
} from '../src/lib/verificationReport';
import type {
  CanonicalVerificationReport,
  EvidenceLevel,
  VerificationCheckItem,
} from '../src/lib/verificationReport';

interface SuiteSpec {
  id: string;
  name: string;
  category: VerificationCheckItem['category'];
  evidenceLevel: EvidenceLevel;
  cmd: string;
  args: string[];
}

function getGitInfo(): { commit?: string; ref?: string } {
  const envCommit = process.env.GITHUB_SHA;
  const envRef = process.env.GITHUB_REF_NAME || process.env.GITHUB_REF;
  if (envCommit) {
    return { commit: envCommit.slice(0, 12), ref: envRef };
  }
  try {
    const commit = execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const ref = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return { commit, ref };
  } catch {
    return {};
  }
}

function stripAnsi(input: string): string {
  // eslint-disable-next-line no-control-regex
  return input.replace(/\x1B\[[0-9;]*[a-zA-Z]/g, '');
}

function summarizeOutput(stdout: string, stderr: string, exitCode: number): string {
  const combined = redactSensitiveText(stripAnsi(`${stdout}\n${stderr}`))
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (combined.length === 0) {
    return exitCode === 0 ? 'Completed cleanly (0 errors).' : `Exited with code ${exitCode}.`;
  }
  const interesting = combined.filter(
    (line) =>
      /PASS|FAIL|passed|failed|built in|ERROR|Error|Benchmark|Phase 4|Golden|ratio|kbps|✓|✅/i.test(line)
  );
  const picked = (interesting.length > 0 ? interesting : combined).slice(-3).join(' | ');
  return picked.length > 260 ? `${picked.slice(0, 257)}...` : picked;
}

function runSuite(spec: SuiteSpec): VerificationCheckItem {
  const start = Date.now();
  const result = spawnSync(spec.cmd, spec.args, {
    encoding: 'utf8',
    env: { ...process.env, FORCE_COLOR: '0' },
    maxBuffer: 10 * 1024 * 1024,
  });
  const durationMs = Date.now() - start;
  const exitCode = result.status ?? 1;
  const passed = exitCode === 0 && !result.error;
  const summary = result.error
    ? `Execution error: ${redactSensitiveText(result.error.message)}`
    : summarizeOutput(result.stdout || '', result.stderr || '', exitCode);

  const badge = passed ? 'PASS' : 'FAIL';
  console.log(`[${badge}] ${spec.id} (${spec.name}) — ${durationMs}ms`);
  if (!passed) {
    console.error(`  -> ${summary}`);
  }

  return {
    id: spec.id,
    name: spec.name,
    category: spec.category,
    evidenceLevel: spec.evidenceLevel,
    status: passed ? 'passed' : 'failed',
    durationMs,
    summary,
    command: `${spec.cmd} ${spec.args.join(' ')}`,
  };
}

function main() {
  const isCi = process.env.GITHUB_ACTIONS === 'true' || process.env.CI === 'true';
  const defaultLevel: EvidenceLevel = isCi ? 'automated-ci' : 'simulated';
  const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';

  const suites: SuiteSpec[] = [
    {
      id: 'SL-TYPECHECK',
      name: 'TypeScript Strict Typecheck (tsc --noEmit)',
      category: 'typecheck',
      evidenceLevel: isCi ? 'automated-ci' : 'simulated',
      cmd: npmCmd,
      args: ['run', 'lint'],
    },
    {
      id: 'SL-BUILD',
      name: 'Vite Production Bundle Build',
      category: 'build',
      evidenceLevel: isCi ? 'automated-ci' : 'simulated',
      cmd: npmCmd,
      args: ['run', 'build'],
    },
    {
      id: 'SL-CODEC',
      name: 'SemantLink Core Codec & Contract v1.1.0 Golden Fixtures',
      category: 'codec',
      evidenceLevel: defaultLevel,
      cmd: npxCmd,
      args: ['tsx', 'semantlink-v2/tests/codec.test.ts'],
    },
    {
      id: 'SL-PHASE3B-E2E',
      name: 'Phase 3B Strata ↔ SemantLink E2E & Phase 3A Wire Alignment',
      category: 'protocol',
      evidenceLevel: defaultLevel,
      cmd: npxCmd,
      args: ['tsx', 'semantlink-v2/tests/strata-semantlink-e2e.test.ts'],
    },
    {
      id: 'SL-PHASE4-RX',
      name: 'Phase 4 Independent Device 2 Receiver (All 12 Requirements)',
      category: 'receiver',
      evidenceLevel: defaultLevel,
      cmd: npxCmd,
      args: ['tsx', 'semantlink-v2/tests/phase4-independent-receiver.test.ts'],
    },
    {
      id: 'SL-BENCH',
      name: 'Semantic Codec & Bandwidth Efficiency Benchmarks',
      category: 'benchmark',
      evidenceLevel: defaultLevel,
      cmd: npxCmd,
      args: ['tsx', 'semantlink-v2/tests/benchmark-suite.ts'],
    },
  ];

  console.log('=== SemantLink v2 Zero-Cost Verification Suite ===');
  const checks = suites.map(runSuite);

  const passed = checks.filter((c) => c.status === 'passed').length;
  const failed = checks.filter((c) => c.status === 'failed').length;
  const git = getGitInfo();

  const report: CanonicalVerificationReport = {
    reportSchemaVersion: VERIFICATION_REPORT_SCHEMA_VERSION,
    contractVersion: VERIFICATION_CONTRACT_VERSION,
    repository: 'semantlink-v2',
    reportKind: 'ci-automated-suite',
    generatedAtIso: new Date().toISOString(),
    gitCommit: git.commit,
    gitRef: git.ref,
    runtimeEnvironment: {
      platform: `${process.platform}-${process.arch}`,
      isCi,
      nodeVersion: process.version,
    },
    evidenceClassification: {
      highestVerifiedLevel: isCi ? 'automated-ci' : 'simulated',
      includesPhysicalHardwareEvidence: false,
      physicalHardwareClaimed: false,
      honestyNotice: isCi
        ? 'All checks above executed on free-tier GitHub Actions Linux CI (automated-ci / simulated sockets). No physical Android radios, cellular carriers, or separate hardware devices were tested in this run.'
        : 'All checks above executed locally in Node.js using simulated transport/loopback sockets. No Android APK compilation, emulator run, or physical hardware testing occurred in this run.',
    },
    summary: {
      totalChecks: checks.length,
      passed,
      failed,
      pendingHardware: PENDING_PHYSICAL_HARDWARE_TESTS.length,
      skipped: 0,
      overallStatus: failed === 0 ? 'passed' : 'failed',
    },
    checks,
    pendingPhysicalHardwareTests: PENDING_PHYSICAL_HARDWARE_TESTS,
  };

  const outDir = path.resolve(process.cwd(), 'verification-reports');
  fs.mkdirSync(outDir, { recursive: true });

  const jsonPath = path.join(outDir, 'semantlink-verification-report.json');
  const mdPath = path.join(outDir, 'SEMANTLINK_VERIFICATION_SUMMARY.md');
  const markdown = renderVerificationMarkdown(report);

  fs.writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  fs.writeFileSync(mdPath, markdown, 'utf8');

  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`, 'utf8');
    } catch {
      // Non-fatal if summary path is not writable
    }
  }

  console.log(`\nReport written: ${path.relative(process.cwd(), jsonPath)}`);
  console.log(`Summary written: ${path.relative(process.cwd(), mdPath)}`);
  console.log(`Result: ${passed}/${checks.length} automated checks passed (${failed} failed). Physical hardware checks pending: ${PENDING_PHYSICAL_HARDWARE_TESTS.length}.`);

  if (failed > 0) {
    process.exit(1);
  }
}

main();
