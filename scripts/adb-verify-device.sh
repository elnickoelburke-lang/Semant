#!/usr/bin/env bash
# ==============================================================================
# SemantLink v2 — Zero-Cost Android ADB Diagnostics & Evidence Collector
# ==============================================================================
# Purpose:
#   Automates Android device detection (strictly distinguishing physical devices
#   from emulators), optional APK install + SHA-256 recording, radio-state
#   diagnostics (Wi-Fi / Cellular / Satellite), Strata endpoint reachability
#   probe, launch stability check, and secret-redacted logcat capture.
#
# Output:
#   - Machine-readable JSON report (schema v1.0.0, Canonical Contract v1.1.0)
#   - Human-readable Markdown summary
#   - Redacted logcat excerpt (NEVER logs Bearer tokens or SE v1 passphrases)
#
# Usage:
#   ./scripts/adb-verify-device.sh [options]
#
# Options:
#   --serial <id>         Target a specific ADB device serial
#   --install <apk>       Install/reinstall APK before testing
#   --package <pkg>       Android package ID (default: com.semantlink.field)
#   --activity <act>      Launch activity (default: .MainActivity)
#   --strata-url <url>    Optional Strata concentrator base URL (http/https)
#   --out-dir <dir>       Output directory (default: ./verification-reports/adb)
#   --stability-sec <n>   Seconds to observe post-launch stability (default: 15)
#   --help                Show usage
# ==============================================================================

set -euo pipefail

SERIAL=""
APK_PATH=""
PACKAGE_ID="com.semantlink.field"
ACTIVITY_NAME=".MainActivity"
STRATA_URL=""
OUT_DIR="./verification-reports/adb"
STABILITY_SEC=15

print_help() {
  sed -n '2,28p' "$0" | sed 's/^# \{0,1\}//'
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --serial)
      SERIAL="${2:-}"
      shift 2
      ;;
    --install)
      APK_PATH="${2:-}"
      shift 2
      ;;
    --package)
      PACKAGE_ID="${2:-com.semantlink.field}"
      shift 2
      ;;
    --activity)
      ACTIVITY_NAME="${2:-.MainActivity}"
      shift 2
      ;;
    --strata-url)
      STRATA_URL="${2:-}"
      shift 2
      ;;
    --out-dir)
      OUT_DIR="${2:-./verification-reports/adb}"
      shift 2
      ;;
    --stability-sec)
      STABILITY_SEC="${2:-15}"
      shift 2
      ;;
    --help|-h)
      print_help
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      print_help >&2
      exit 2
      ;;
  esac
done

if ! [[ "$STABILITY_SEC" =~ ^[0-9]+$ ]]; then
  echo "ERROR: --stability-sec must be a non-negative integer." >&2
  exit 2
fi

if ! command -v adb >/dev/null 2>&1; then
  echo "ERROR: 'adb' not found on PATH. Install free Android Platform Tools first." >&2
  exit 1
fi

ADB_CMD=(adb)
if [[ -n "$SERIAL" ]]; then
  ADB_CMD+=(-s "$SERIAL")
fi

# Verify exactly one online device if --serial was omitted
DEVICE_LIST=$(adb devices | awk 'NR>1 && $2=="device" {print $1}')
DEVICE_COUNT=$(printf '%s\n' "$DEVICE_LIST" | awk 'NF{c++} END{print c+0}')
if [[ -z "$SERIAL" ]]; then
  if [[ "$DEVICE_COUNT" -eq 0 ]]; then
    echo "ERROR: No authorized ADB devices connected. Enable USB Debugging and accept the RSA prompt on the phone." >&2
    exit 1
  elif [[ "$DEVICE_COUNT" -gt 1 ]]; then
    echo "ERROR: Multiple ADB devices detected. Re-run with --serial <id>:" >&2
    printf '%s\n' "$DEVICE_LIST" >&2
    exit 1
  fi
  SERIAL=$(printf '%s\n' "$DEVICE_LIST" | head -n 1)
  ADB_CMD=(adb -s "$SERIAL")
fi

mkdir -p "$OUT_DIR"
STAMP=$(date -u +"%Y%m%dT%H%M%SZ")
GENERATED_ISO=$(date -u +"%Y-%m-%dT%H:%M:%SZ")

redact_stream() {
  sed -E \
    -e 's/Bearer[[:space:]]+[A-Za-z0-9._~+\/=-]{6,}/Bearer [REDACTED]/Ig' \
    -e 's/(passphrase|token|secret|authorization|api_?key)[[:space:]]*[:=][[:space:]]*"?[^[:space:]",;}{]+"?/\1=[REDACTED]/Ig' \
    -e 's/([?&](token|key|passphrase|secret|ticket|auth)=)[^&[:space:]]+/\1[REDACTED]/Ig'
}

json_escape() {
  local s="${1:-}"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/\\n}"
  s="${s//$'\r'/}"
  s="${s//$'\t'/\\t}"
  printf '%s' "$s"
}

get_prop() {
  "${ADB_CMD[@]}" shell getprop "$1" 2>/dev/null | tr -d '\r\n'
}

echo "=== SemantLink v2 ADB Device Verification ($SERIAL) ==="

MODEL=$(get_prop "ro.product.model")
MANUFACTURER=$(get_prop "ro.product.manufacturer")
ANDROID_RELEASE=$(get_prop "ro.build.version.release")
ANDROID_SDK=$(get_prop "ro.build.version.sdk")
CPU_ABI=$(get_prop "ro.product.cpu.abi")
QEMU_PROP=$(get_prop "ro.kernel.qemu")
HARDWARE_PROP=$(get_prop "ro.hardware")
FINGERPRINT_PROP=$(get_prop "ro.build.fingerprint")
CHARACTERISTICS=$(get_prop "ro.build.characteristics")

IS_EMULATOR="false"
if [[ "$QEMU_PROP" == "1" ]] \
  || [[ "$SERIAL" == emulator-* ]] \
  || [[ "$HARDWARE_PROP" =~ (ranchu|goldfish) ]] \
  || [[ "$FINGERPRINT_PROP" =~ (generic|emulator|sdk_gphone) ]] \
  || [[ "$CHARACTERISTICS" =~ emulator ]]; then
  IS_EMULATOR="true"
fi

if [[ "$IS_EMULATOR" == "true" ]]; then
  EVIDENCE_LEVEL="emulator"
  PHYSICAL_CLAIMED="false"
  HONESTY_NOTICE="ADB detected an Android emulator (qemu=${QEMU_PROP}, hardware=${HARDWARE_PROP}). Evidence is strictly classified as 'emulator' and NEVER counts as physical-device verification."
else
  EVIDENCE_LEVEL="physical-device"
  PHYSICAL_CLAIMED="true"
  HONESTY_NOTICE="ADB captured diagnostics from a physical Android handset (${MANUFACTURER} ${MODEL}, Android ${ANDROID_RELEASE} / API ${ANDROID_SDK}). Validate accompanying two-device live session evidence before signing off full cross-repo hardware readiness."
fi

echo "Device: ${MANUFACTURER} ${MODEL} (Android ${ANDROID_RELEASE}, API ${ANDROID_SDK}, ABI ${CPU_ABI})"
echo "Classification: ${EVIDENCE_LEVEL}"

# Optional APK installation + SHA-256
APK_SHA256="not-provided"
INSTALL_STATUS="skipped"
INSTALL_SUMMARY="No --install APK path supplied; testing already-installed package."
if [[ -n "$APK_PATH" ]]; then
  if [[ ! -f "$APK_PATH" ]]; then
    echo "ERROR: APK file not found: $APK_PATH" >&2
    exit 1
  fi
  if command -v sha256sum >/dev/null 2>&1; then
    APK_SHA256=$(sha256sum "$APK_PATH" | awk '{print $1}')
  elif command -v shasum >/dev/null 2>&1; then
    APK_SHA256=$(shasum -a 256 "$APK_PATH" | awk '{print $1}')
  fi
  echo "Installing APK (sha256=${APK_SHA256})..."
  if "${ADB_CMD[@]}" install -r -g "$APK_PATH" >/dev/null 2>&1; then
    INSTALL_STATUS="passed"
    INSTALL_SUMMARY="Installed $(basename "$APK_PATH") cleanly (sha256=${APK_SHA256:0:16}...)."
  else
    INSTALL_STATUS="failed"
    INSTALL_SUMMARY="adb install failed for $(basename "$APK_PATH")."
  fi
fi

# Verify package presence
PKG_INSTALLED="false"
if "${ADB_CMD[@]}" shell pm path "$PACKAGE_ID" 2>/dev/null | grep -q "package:"; then
  PKG_INSTALLED="true"
fi

# Radio & Connectivity Inspection
echo "Capturing radio & network interface state..."
CONNECTIVITY_RAW=$("${ADB_CMD[@]}" shell dumpsys connectivity 2>/dev/null | head -n 220 | redact_stream || true)
WIFI_ACTIVE="false"
CELL_ACTIVE="false"
SATELLITE_DETECTED="false"
VPN_ACTIVE="false"

if printf '%s\n' "$CONNECTIVITY_RAW" | grep -qiE "TRANSPORT_WIFI|type: WIFI.*CONNECTED"; then
  WIFI_ACTIVE="true"
fi
if printf '%s\n' "$CONNECTIVITY_RAW" | grep -qiE "TRANSPORT_CELLULAR|type: MOBILE.*CONNECTED"; then
  CELL_ACTIVE="true"
fi
if printf '%s\n' "$CONNECTIVITY_RAW" | grep -qiE "TRANSPORT_SATELLITE"; then
  SATELLITE_DETECTED="true"
fi
if printf '%s\n' "$CONNECTIVITY_RAW" | grep -qiE "TRANSPORT_VPN"; then
  VPN_ACTIVE="true"
fi

IFACE_SUMMARY=$("${ADB_CMD[@]}" shell ip -o addr show up 2>/dev/null | awk '{print $2 ":" $4}' | tr '\n' ' ' | sed 's/[[:space:]]*$//' || true)
RADIO_STATUS="passed"
RADIO_SUMMARY="wifi=${WIFI_ACTIVE}, cellular=${CELL_ACTIVE}, satellite=${SATELLITE_DETECTED}, vpn=${VPN_ACTIVE}; interfaces=[${IFACE_SUMMARY:-none}]"

# Optional Strata Endpoint Reachability Probe (from host + sanitized origin only)
STRATA_ORIGIN="not-configured"
STRATA_PROBE_STATUS="skipped"
STRATA_PROBE_SUMMARY="No --strata-url supplied."
if [[ -n "$STRATA_URL" ]]; then
  if [[ "$STRATA_URL" =~ ^(https?://[^/?#]+) ]]; then
    STRATA_ORIGIN="${BASH_REMATCH[1]}"
    if command -v curl >/dev/null 2>&1; then
      HTTP_CODE=$(curl -sS -o /dev/null -w "%{http_code}" --max-time 8 "${STRATA_ORIGIN}/api/strata/introspect" || echo "000")
      if [[ "$HTTP_CODE" == "200" || "$HTTP_CODE" == "401" || "$HTTP_CODE" == "403" ]]; then
        STRATA_PROBE_STATUS="passed"
        STRATA_PROBE_SUMMARY="Reached ${STRATA_ORIGIN}/api/strata/introspect (HTTP ${HTTP_CODE}; 401/403 expected without Bearer token)."
      else
        STRATA_PROBE_STATUS="failed"
        STRATA_PROBE_SUMMARY="Probe to ${STRATA_ORIGIN}/api/strata/introspect returned HTTP ${HTTP_CODE}."
      fi
    else
      STRATA_PROBE_STATUS="skipped"
      STRATA_PROBE_SUMMARY="curl not installed on host; skipped reachability probe."
    fi
  else
    STRATA_PROBE_STATUS="failed"
    STRATA_PROBE_SUMMARY="Invalid --strata-url (must start with http:// or https://)."
  fi
fi

# Launch App & Observe Crash-Free Stability
LAUNCH_STATUS="failed"
LAUNCH_SUMMARY="Package ${PACKAGE_ID} is not installed."
FATAL_COUNT=0
LOGCAT_FILE="${OUT_DIR}/logcat-${EVIDENCE_LEVEL}-${STAMP}.txt"

if [[ "$PKG_INSTALLED" == "true" ]]; then
  echo "Launching ${PACKAGE_ID}/${ACTIVITY_NAME} and observing for ${STABILITY_SEC}s..."
  "${ADB_CMD[@]}" logcat -c 2>/dev/null || true
  "${ADB_CMD[@]}" shell am force-stop "$PACKAGE_ID" 2>/dev/null || true
  if "${ADB_CMD[@]}" shell am start -W -n "${PACKAGE_ID}/${ACTIVITY_NAME}" >/dev/null 2>&1; then
    sleep "$STABILITY_SEC"
    APP_PID=$("${ADB_CMD[@]}" shell pidof "$PACKAGE_ID" 2>/dev/null | tr -d '\r\n' || true)
    "${ADB_CMD[@]}" logcat -d -v time 2>/dev/null \
      | grep -E "StrataBondPlugin|SemantLink|Capacitor|AndroidRuntime|FATAL EXCEPTION|${PACKAGE_ID}" \
      | tail -n 300 \
      | redact_stream > "$LOGCAT_FILE" || true
    FATAL_COUNT=$(grep -c "FATAL EXCEPTION" "$LOGCAT_FILE" 2>/dev/null || true)
    if [[ -n "$APP_PID" && "$FATAL_COUNT" -eq 0 ]]; then
      LAUNCH_STATUS="passed"
      LAUNCH_SUMMARY="App remained running (pid=${APP_PID}) for ${STABILITY_SEC}s with 0 FATAL EXCEPTION entries."
    else
      LAUNCH_STATUS="failed"
      LAUNCH_SUMMARY="App process check failed (pid='${APP_PID:-none}', fatalExceptions=${FATAL_COUNT}). Inspect $(basename "$LOGCAT_FILE")."
    fi
  else
    LAUNCH_STATUS="failed"
    LAUNCH_SUMMARY="am start failed for ${PACKAGE_ID}/${ACTIVITY_NAME}."
  fi
fi

# Compute check summary counts
PASSED_COUNT=0
FAILED_COUNT=0
SKIPPED_COUNT=0
for st in "$INSTALL_STATUS" "$RADIO_STATUS" "$STRATA_PROBE_STATUS" "$LAUNCH_STATUS"; do
  case "$st" in
    passed) PASSED_COUNT=$((PASSED_COUNT + 1)) ;;
    failed) FAILED_COUNT=$((FAILED_COUNT + 1)) ;;
    skipped) SKIPPED_COUNT=$((SKIPPED_COUNT + 1)) ;;
  esac
done

OVERALL_STATUS="passed"
if [[ "$FAILED_COUNT" -gt 0 ]]; then
  OVERALL_STATUS="failed"
fi

JSON_OUT="${OUT_DIR}/adb-evidence-${EVIDENCE_LEVEL}-${STAMP}.json"
MD_OUT="${OUT_DIR}/adb-evidence-${EVIDENCE_LEVEL}-${STAMP}.md"

cat > "$JSON_OUT" <<EOF
{
  "reportSchemaVersion": "1.0.0",
  "contractVersion": "1.1.0",
  "repository": "semantlink-v2",
  "reportKind": "adb-device-capture",
  "generatedAtIso": "$(json_escape "$GENERATED_ISO")",
  "runtimeEnvironment": {
    "platform": "android-adb",
    "isCi": $( [[ "${GITHUB_ACTIONS:-}" == "true" ]] && echo "true" || echo "false" ),
    "isNativeCapacitor": true
  },
  "deviceInfo": {
    "manufacturer": "$(json_escape "$MANUFACTURER")",
    "model": "$(json_escape "$MODEL")",
    "androidRelease": "$(json_escape "$ANDROID_RELEASE")",
    "androidSdk": "$(json_escape "$ANDROID_SDK")",
    "cpuAbi": "$(json_escape "$CPU_ABI")",
    "isEmulatorDetected": ${IS_EMULATOR},
    "packageId": "$(json_escape "$PACKAGE_ID")",
    "apkSha256": "$(json_escape "$APK_SHA256")"
  },
  "radioState": {
    "wifiActive": ${WIFI_ACTIVE},
    "cellularActive": ${CELL_ACTIVE},
    "satelliteDetected": ${SATELLITE_DETECTED},
    "vpnActive": ${VPN_ACTIVE},
    "interfaces": "$(json_escape "${IFACE_SUMMARY:-none}")"
  },
  "evidenceClassification": {
    "highestVerifiedLevel": "${EVIDENCE_LEVEL}",
    "includesPhysicalHardwareEvidence": ${PHYSICAL_CLAIMED},
    "physicalHardwareClaimed": ${PHYSICAL_CLAIMED},
    "honestyNotice": "$(json_escape "$HONESTY_NOTICE")"
  },
  "summary": {
    "totalChecks": 4,
    "passed": ${PASSED_COUNT},
    "failed": ${FAILED_COUNT},
    "pendingHardware": $( [[ "$IS_EMULATOR" == "true" ]] && echo "6" || echo "5" ),
    "skipped": ${SKIPPED_COUNT},
    "overallStatus": "${OVERALL_STATUS}"
  },
  "checks": [
    {
      "id": "ADB-INSTALL",
      "name": "APK Sideload & SHA-256 Verification",
      "category": "android-apk",
      "evidenceLevel": "${EVIDENCE_LEVEL}",
      "status": "${INSTALL_STATUS}",
      "summary": "$(json_escape "$INSTALL_SUMMARY")"
    },
    {
      "id": "ADB-RADIO",
      "name": "Android Connectivity & Multi-Radio State Inspection",
      "category": "physical-hardware",
      "evidenceLevel": "${EVIDENCE_LEVEL}",
      "status": "${RADIO_STATUS}",
      "summary": "$(json_escape "$RADIO_SUMMARY")"
    },
    {
      "id": "ADB-STRATA-PROBE",
      "name": "Strata Concentrator Endpoint Reachability",
      "category": "protocol",
      "evidenceLevel": "${EVIDENCE_LEVEL}",
      "status": "${STRATA_PROBE_STATUS}",
      "summary": "$(json_escape "$STRATA_PROBE_SUMMARY")"
    },
    {
      "id": "ADB-LAUNCH-STABILITY",
      "name": "SemantLink APK Launch & ${STABILITY_SEC}s Crash-Free Stability",
      "category": "emulator-smoke",
      "evidenceLevel": "${EVIDENCE_LEVEL}",
      "status": "${LAUNCH_STATUS}",
      "summary": "$(json_escape "$LAUNCH_SUMMARY")"
    }
  ],
  "artifacts": {
    "redactedLogcatFile": "$(json_escape "$(basename "$LOGCAT_FILE")")"
  }
}
EOF

cat > "$MD_OUT" <<EOF
# SemantLink v2 ADB Device Evidence Report

- **Schema Version:** \`1.0.0\` · **Contract:** \`v1.1.0\`
- **Generated (UTC):** \`${GENERATED_ISO}\`
- **Evidence Level:** \`${EVIDENCE_LEVEL}\`
- **Physical Hardware Claimed:** \`${PHYSICAL_CLAIMED}\`
- **Device:** ${MANUFACTURER} ${MODEL} (Android ${ANDROID_RELEASE} / API ${ANDROID_SDK} / ${CPU_ABI})
- **APK SHA-256:** \`${APK_SHA256}\`
- **Radios:** Wi-Fi=\`${WIFI_ACTIVE}\`, Cellular=\`${CELL_ACTIVE}\`, Satellite=\`${SATELLITE_DETECTED}\`, VPN=\`${VPN_ACTIVE}\`

> **Evidence Boundary:** ${HONESTY_NOTICE}

| ID | Check | Evidence Level | Status | Summary |
|---|---|---|---|---|
| \`ADB-INSTALL\` | APK Sideload & SHA-256 | \`${EVIDENCE_LEVEL}\` | \`${INSTALL_STATUS}\` | ${INSTALL_SUMMARY} |
| \`ADB-RADIO\` | Multi-Radio State | \`${EVIDENCE_LEVEL}\` | \`${RADIO_STATUS}\` | ${RADIO_SUMMARY} |
| \`ADB-STRATA-PROBE\` | Strata Endpoint Probe | \`${EVIDENCE_LEVEL}\` | \`${STRATA_PROBE_STATUS}\` | ${STRATA_PROBE_SUMMARY} |
| \`ADB-LAUNCH-STABILITY\` | Launch Stability (${STABILITY_SEC}s) | \`${EVIDENCE_LEVEL}\` | \`${LAUNCH_STATUS}\` | ${LAUNCH_SUMMARY} |

Redacted logcat saved to \`$(basename "$LOGCAT_FILE")\`.
EOF

echo ""
echo "Evidence JSON: $JSON_OUT"
echo "Evidence MD:   $MD_OUT"
echo "Logcat:        $LOGCAT_FILE"
echo "Overall:       ${OVERALL_STATUS} (${PASSED_COUNT} passed, ${FAILED_COUNT} failed, ${SKIPPED_COUNT} skipped)"

if [[ "$FAILED_COUNT" -gt 0 ]]; then
  exit 1
fi
