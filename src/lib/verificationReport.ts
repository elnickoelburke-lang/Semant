/**
 * Canonical Zero-Cost Verification Report Schema (v1.0.0)
 * Shared by SemantLink v2 automated CI runner, ADB physical-device evidence
 * collector, in-app Two-Device Verification Mode, and the companion Strata01
 * verification pipeline.
 *
 * Security policy:
 * - Never store raw Bearer tokens, SE v1 passphrases, private keys, or URL
 *   credentials/query secrets in any generated JSON or Markdown artifact.
 * - Always classify evidence honestly (`simulated`, `automated-ci`, `emulator`,
 *   or `physical-device`). Physical verification MUST NEVER be claimed without
 *   validated external hardware evidence.
 */

export const VERIFICATION_REPORT_SCHEMA_VERSION = '1.0.0' as const;
export const VERIFICATION_CONTRACT_VERSION = '1.1.0' as const;

export type EvidenceLevel = 'simulated' | 'automated-ci' | 'emulator' | 'physical-device';

export type VerificationStatus = 'passed' | 'failed' | 'pending-hardware' | 'skipped';

export interface VerificationCheckItem {
  id: string;
  name: string;
  category:
    | 'typecheck'
    | 'build'
    | 'codec'
    | 'protocol'
    | 'crypto'
    | 'receiver'
    | 'benchmark'
    | 'android-apk'
    | 'emulator-smoke'
    | 'two-device-e2e'
    | 'physical-hardware';
  evidenceLevel: EvidenceLevel;
  status: VerificationStatus;
  durationMs?: number;
  summary: string;
  command?: string;
}

export interface PendingHardwareRequirement {
  id: string;
  repository: 'strata01' | 'semantlink-v2' | 'cross-repo';
  title: string;
  requiredHardware: string;
  acceptanceCriteria: string;
  status: 'awaiting-physical-hardware';
}

export interface TwoDeviceSessionEvidence {
  sessionRole: 'device-2-semantlink-receiver';
  strataEndpointOrigin: string;
  cid: string;
  streamId: number;
  testerLabel: string;
  deviceDescription: string;
  networkRadiosUsed: string;
  declaredEvidenceLevel: EvidenceLevel;
  telemetryObserved: {
    operationalMode: string | null;
    recommendedQuantizationBits: number | null;
    activePathCount: number | null;
    lossPct: number | null;
    avgRttMs: number | null;
  };
  receiverMetrics: {
    framesReceived: number;
    framesDecrypted: number;
    visualKeyframesDecoded: number;
    visualDeltasDecoded: number;
    audioFramesDecoded: number;
    pliRequestsSent: number;
    cursorFramesRecovered: number;
    duplicatesRejected: number;
    malformedRejected: number;
    decryptFailures: number;
    reconnectCount: number;
  };
  checklist: {
    directWsAuthenticated: boolean;
    localSeV1Decrypted: boolean;
    slKeyframeReconstructed: boolean;
    sdDeltaSequenced: boolean;
    saAudioDecoded: boolean;
    liveTelemetryReceived: boolean;
    pliRecoveryVerified: boolean;
    cursorSyncVerified: boolean;
    device1DisconnectSurvived: boolean;
  };
  notes: string;
}

export interface CanonicalVerificationReport {
  reportSchemaVersion: typeof VERIFICATION_REPORT_SCHEMA_VERSION;
  contractVersion: typeof VERIFICATION_CONTRACT_VERSION;
  repository: 'semantlink-v2' | 'strata01';
  reportKind: 'ci-automated-suite' | 'two-device-receiver-session' | 'adb-device-capture';
  generatedAtIso: string;
  gitCommit?: string;
  gitRef?: string;
  runtimeEnvironment: {
    platform: string;
    isCi: boolean;
    isNativeCapacitor?: boolean;
    nodeVersion?: string;
    userAgent?: string;
  };
  evidenceClassification: {
    highestVerifiedLevel: EvidenceLevel;
    includesPhysicalHardwareEvidence: boolean;
    physicalHardwareClaimed: false | true;
    honestyNotice: string;
  };
  summary: {
    totalChecks: number;
    passed: number;
    failed: number;
    pendingHardware: number;
    skipped: number;
    overallStatus: 'passed' | 'failed' | 'incomplete';
  };
  checks: VerificationCheckItem[];
  twoDeviceSession?: TwoDeviceSessionEvidence;
  pendingPhysicalHardwareTests: PendingHardwareRequirement[];
}

export const PENDING_PHYSICAL_HARDWARE_TESTS: PendingHardwareRequirement[] = [
  {
    id: 'HW-01',
    repository: 'strata01',
    title: 'Dual Physical Radio Socket Pinning (Wi-Fi + 5G/LTE)',
    requiredHardware: 'Physical Android 10+ phone with active SIM cellular data + separate Wi-Fi AP',
    acceptanceCriteria:
      'ConnectivityManager binds Wi-Fi and Cellular sockets concurrently with non-zero traffic across both physical NICs.',
    status: 'awaiting-physical-hardware',
  },
  {
    id: 'HW-02',
    repository: 'strata01',
    title: 'Real Carrier Link Drop & Zero-Interruption Handoff Measurement',
    requiredHardware: 'Physical Android phone (Wi-Fi + Cellular) + live Strata concentrator',
    acceptanceCriteria:
      'Toggling Wi-Fi off mid-stream yields measured real-world packet loss, XOR-FEC recovery, and continuity on cellular.',
    status: 'awaiting-physical-hardware',
  },
  {
    id: 'HW-03',
    repository: 'strata01',
    title: 'Android VpnService TUN Routing & OS Consent Dialogs',
    requiredHardware: 'Physical Android phone (unrooted, stock OS)',
    acceptanceCriteria:
      'StrataVpnService establishes real TUN interface, passes encrypted streamId=8800 traffic, and survives screen-off / Doze.',
    status: 'awaiting-physical-hardware',
  },
  {
    id: 'HW-04',
    repository: 'strata01',
    title: 'Android 15+ Satellite NTN Path Detection',
    requiredHardware: 'Physical Android 15+ handset with carrier/OEM satellite NTN capability',
    acceptanceCriteria:
      'TRANSPORT_SATELLITE callback triggers satcom-handoff mode and drops recommendedQuantizationBits to 8.',
    status: 'awaiting-physical-hardware',
  },
  {
    id: 'HW-05',
    repository: 'cross-repo',
    title: 'True Two-Device Physical E2E (Device 1 Strata -> Strata Concentrator -> Device 2 SemantLink)',
    requiredHardware: 'Two separate physical devices on independent networks + reachable Strata concentrator',
    acceptanceCriteria:
      'Device 1 transmits SE v1 SL/SD/SA over physical radio; Device 2 authenticates to /ws/strata, decrypts locally, decodes live scene + survival audio, and survives Device 1 disconnect + Device 2 network toggle.',
    status: 'awaiting-physical-hardware',
  },
  {
    id: 'HW-06',
    repository: 'semantlink-v2',
    title: 'Physical Android Device 2 Camera/Mic/TTS + Capacitor APK Stability',
    requiredHardware: 'Physical Android 10+ device with SemantLink verification APK sideloaded',
    acceptanceCriteria:
      'Zero ANR/crashes over 15-minute run, StrataBondPlugin radio reporting matches dumpsys, local SE v1 WebCrypto + scrypt decode stays within real-time frame budget, and offline SpeechSynthesis audio plays cleanly.',
    status: 'awaiting-physical-hardware',
  },
];

/**
 * Redacts Bearer tokens, authorization headers, passphrases, and query secrets
 * before writing any log line or summary into a report artifact.
 */
export function redactSensitiveText(input: string): string {
  return input
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer [REDACTED]')
    .replace(/(passphrase|token|secret|authorization|api[_-]?key)\s*[:=]\s*["']?[^\s"',;}{]+["']?/gi, '$1=[REDACTED]')
    .replace(/([?&](?:token|key|passphrase|secret|ticket|auth)=)[^&\s]+/gi, '$1[REDACTED]');
}

/**
 * Strips credentials, paths with tokens, and query parameters from an endpoint URL
 * so reports only record the safe origin (scheme + host + port).
 */
export function sanitizeEndpointOrigin(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return 'not-configured';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return 'invalid-protocol';
    }
    return parsed.origin;
  } catch {
    return 'invalid-url';
  }
}

export function renderVerificationMarkdown(report: CanonicalVerificationReport): string {
  const lines: string[] = [];
  lines.push(`# SemantLink v2 Verification Report (${report.reportKind})`);
  lines.push('');
  lines.push(`- **Schema Version:** \`${report.reportSchemaVersion}\``);
  lines.push(`- **Canonical Contract:** \`v${report.contractVersion}\``);
  lines.push(`- **Repository:** \`${report.repository}\``);
  lines.push(`- **Generated (UTC):** \`${report.generatedAtIso}\``);
  if (report.gitCommit) {
    lines.push(`- **Git Commit:** \`${report.gitCommit}\`${report.gitRef ? ` (\`${report.gitRef}\`)` : ''}`);
  }
  lines.push(`- **Highest Evidence Level in This Report:** \`${report.evidenceClassification.highestVerifiedLevel}\``);
  lines.push(
    `- **Physical Hardware Verified in This Report:** \`${
      report.evidenceClassification.physicalHardwareClaimed ? 'YES (External Hardware Attached)' : 'NO'
    }\``
  );
  lines.push(`- **Overall Status:** \`${report.summary.overallStatus.toUpperCase()}\``);
  lines.push('');
  lines.push(`> **Evidence Boundary:** ${report.evidenceClassification.honestyNotice}`);
  lines.push('');

  lines.push('## Verification Results');
  lines.push('');
  lines.push('| ID | Check | Evidence Level | Status | Duration | Summary |');
  lines.push('|---|---|---|---|---|---|');
  for (const check of report.checks) {
    const dur = typeof check.durationMs === 'number' ? `${check.durationMs} ms` : '—';
    const cleanSummary = redactSensitiveText(check.summary).replace(/\|/g, '\\|');
    lines.push(
      `| \`${check.id}\` | ${check.name} | \`${check.evidenceLevel}\` | \`${check.status}\` | ${dur} | ${cleanSummary} |`
    );
  }
  lines.push('');

  if (report.twoDeviceSession) {
    const s = report.twoDeviceSession;
    lines.push('## Two-Device Verification Session (Device 2 Receiver)');
    lines.push('');
    lines.push(`- **Declared Evidence Level:** \`${s.declaredEvidenceLevel}\``);
    lines.push(`- **Strata Endpoint Origin:** \`${s.strataEndpointOrigin}\``);
    lines.push(`- **Session CID:** \`${s.cid || 'unspecified'}\` (Stream \`#${s.streamId}\`)`);
    lines.push(`- **Tester / Device:** ${redactSensitiveText(s.testerLabel || 'Unspecified')} — ${redactSensitiveText(s.deviceDescription || 'Unspecified')}`);
    lines.push(`- **Network / Radios:** ${redactSensitiveText(s.networkRadiosUsed || 'Unspecified')}`);
    lines.push(
      `- **Receiver Counters:** ${s.receiverMetrics.framesReceived} rx · ${s.receiverMetrics.framesDecrypted} SE v1 decrypted · ${s.receiverMetrics.visualKeyframesDecoded} SL · ${s.receiverMetrics.visualDeltasDecoded} SD · ${s.receiverMetrics.audioFramesDecoded} SA · ${s.receiverMetrics.pliRequestsSent} PLI · ${s.receiverMetrics.cursorFramesRecovered} cursor sync · ${s.receiverMetrics.decryptFailures} GCM fail`
    );
    if (s.notes.trim()) {
      lines.push(`- **Tester Notes:** ${redactSensitiveText(s.notes.trim())}`);
    }
    lines.push('');
  }

  lines.push('## Physical Hardware Tests Still Awaiting External Hardware');
  lines.push('');
  lines.push('| ID | Scope | Test | Required Hardware | Status |');
  lines.push('|---|---|---|---|---|');
  for (const hw of report.pendingPhysicalHardwareTests) {
    lines.push(
      `| \`${hw.id}\` | \`${hw.repository}\` | ${hw.title} | ${hw.requiredHardware} | \`${hw.status}\` |`
    );
  }
  lines.push('');

  return lines.join('\n');
}
