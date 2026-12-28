# Strata + SemantLink v2 — Zero-Cost Physical Verification Programme

**Canonical Integration Contract:** `v1.1.0`  
**Verification Report Schema:** `v1.0.0`  
**Cost Model:** `$0` — uses only free-tier GitHub Actions (`ubuntu-latest`), GitHub Artifacts/Releases, free Android Platform Tools (`adb`), free local Android Studio AVD emulators, and legitimate zero-cost volunteer developer communities. No paid subscriptions, paid APIs, or paid device farms are used.

---

## 1. Evidence Classification Policy (Strict Honesty Boundary)

Every machine-readable JSON report and Markdown summary generated across **SemantLink v2** and **Strata01** tags each check with one of four mutually exclusive evidence levels:

| Evidence Level | Meaning | Counts as Physical Hardware Verification? |
|---|---|---|
| `simulated` | Local Node/Vitest/TSX suites using loopback WebSockets, synthetic loss, and Contract v1.1.0 golden fixtures | **NO** |
| `automated-ci` | Free-tier GitHub Actions `ubuntu-latest` builds (TypeScript, Vite, Cargo/Rust, Android Gradle APK compilation, automated suites) | **NO** |
| `emulator` | Android AVD / KVM x86_64 emulator smoke runs (`ro.kernel.qemu=1` or `emulator-*` serial) | **NO** |
| `physical-device` | Genuine physical Android handset verified via USB/Wireless ADB (`isEmulatorDetected: false`) + real two-device session | **YES** (only for the specific checks observed and validated) |

> **Hard Rule:** Physical verification is **NOT claimed** for either repository until genuine `physical-device` JSON evidence and redacted logs from real external hardware have been received and validated.

---

## 2. Zero-Cost Verification Pipeline Architecture

### A. SemantLink v2 (This Repository)
1. **Unified Local & CI Test Runner (`npm run verify:ci` → `scripts/run-verification-suite.ts`)**
   - Runs `tsc --noEmit`, `vite build`, `codec.test.ts`, `strata-semantlink-e2e.test.ts`, `phase4-independent-receiver.test.ts`, and `benchmark-suite.ts`.
   - Emits `verification-reports/semantlink-verification-report.json` (`reportSchemaVersion: "1.0.0"`) and `verification-reports/SEMANTLINK_VERIFICATION_SUMMARY.md`.
2. **Free-Tier GitHub Actions CI (`.github/workflows/android-apk.yml`)**
   - `verify-semantlink-suites`: runs `npm run verify:ci`, checks `bash -n scripts/adb-verify-device.sh`, posts Markdown summary to GitHub Step Summary, and uploads JSON + Markdown artifacts (`retention-days: 30`).
   - `build-android-apk`: compiles the dedicated Capacitor physical-device verification APK (`SemantLink-device2-verify-debug.apk` with `StrataBondPlugin.java`), uses Gradle dependency caching to stay fast within free-tier minutes, computes `SHA256SUMS.txt`, and packages the complete `SemantLink-device2-verification-kit` artifact.
   - `emulator-smoke-test` *(opt-in via `workflow_dispatch` → `run_emulator_smoke: true`)*: boots an Android API 34 KVM emulator on free `ubuntu-latest`, installs the APK, runs `scripts/adb-verify-device.sh`, and uploads evidence strictly tagged `emulator`.
3. **Automated ADB Diagnostics & Evidence Collector (`scripts/adb-verify-device.sh`)**
   - Auto-detects emulator vs physical handset (`ro.kernel.qemu`, `ro.hardware`, `ro.build.fingerprint`, serial).
   - Optionally installs the verification APK and records its SHA-256 checksum.
   - Captures active Wi-Fi, Cellular, Satellite (`TRANSPORT_SATELLITE`), VPN, and interface addresses via `dumpsys connectivity` and `ip addr`.
   - Probes Strata concentrator reachability (`/api/strata/introspect`, sanitized origin only).
   - Launches `com.semantlink.field/.MainActivity`, monitors crash-free stability, and saves a secret-redacted `logcat` excerpt alongside JSON + Markdown evidence.
4. **In-App Two-Device Verification Mode (`src/components/LiveReceiverPanel.tsx`)**
   - Available inside **Direct Strata `/ws/strata` (Device 2)** via the **Two-Device Verify Mode** button.
   - Tracks real-time pass/wait indicators for `/ws/strata` auth, local `SE v1` decryption, `SL` keyframes, `SD` deltas, `SA` survival audio, live Strata telemetry, authenticated PLI, HTTP cursor sync, and tester-confirmed Device 1 disconnect continuity.
   - Exports secret-free JSON (`reportSchemaVersion: "1.0.0"`) and clipboard Markdown summaries (Bearer tokens, SE v1 passphrases, and URL query secrets are strictly excluded/redacted).

### B. Companion Strata01 Repository (Rust + Native Dual-Link Android APK)
Strata01 lives in its own separate repository and owns the Rust Linux daemon (`native/rust-linux/`) and native Kotlin dual-link Android APK (`native/android/`, `io.strata.duallink`). It already has its own five-job workflow at `elnickoelburke-lang/Strata01/.github/workflows/main.yml`: web/contract verification, Rust/Linux build and tests, Android APK/JVM tests, Android emulator smoke test, and unified verification-report generation. Keep the repositories separate; SemantLink's cross-repository contract job checks compatibility against the explicitly pinned Strata commit.
1. `verify-strata-ts`: runs Strata's TypeScript build, lint, and all `13/13` automated suites (Contract v1.1.0 + Dual-Link consolidation), emitting `strata-verification-report.json` (`reportSchemaVersion: "1.0.0"`, `repository: "strata01"`).
2. `verify-strata-rust`: runs `cargo test --manifest-path native/rust-linux/Cargo.toml` and `cargo build --release` on free `ubuntu-latest` with `Swatinem/rust-cache@v2`.
3. `build-strata-android-apk`: compiles `native/android` (`./gradlew testDebugUnitTest assembleDebug --no-daemon`) with Java 21 + Gradle cache, computes `SHA256SUMS.txt`, and uploads `Strata-device1-duallink-debug.apk`.
4. `adb-verify-strata.sh`: mirrors `scripts/adb-verify-device.sh` targeting `io.strata.duallink`, verifying dual Wi-Fi + Cellular socket pinning and `StrataVpnService` state without logging credentials.

---

## 3. Step-by-Step Physical Tester Instructions

### Prerequisites (100% Free)
- **Device 1 (Sender):** Physical Android 10+ phone (with SIM data + Wi-Fi) or laptop running Strata01 + SemantLink encoder connected to a reachable Strata concentrator.
- **Device 2 (Independent Receiver):** Separate physical Android 10+ phone (ideally on an independent cellular or Wi-Fi network) with USB Debugging enabled (`Settings → About phone → Tap Build number 7x → Developer options → USB debugging`).
- **Host PC (Optional for ADB automation):** Free [Android SDK Platform-Tools](https://developer.android.com/tools/releases/platform-tools) (`adb`).

### Step 1 — Download & Verify the Free CI Artifacts
1. Open the latest passing GitHub Actions run of **SemantLink v2 Zero-Cost CI & Android Verification APK** (or latest GitHub Release).
2. Download `SemantLink-device2-verification-kit.zip` and unzip it.
3. Verify integrity before installing:
   ```bash
   sha256sum -c SHA256SUMS.txt
   ```

### Step 2 — Run Automated ADB Diagnostics on Device 2
Connect Device 2 via USB (or Wireless Debugging) and run:
```bash
chmod +x adb-verify-device.sh
./adb-verify-device.sh \
  --install SemantLink-device2-verify-debug.apk \
  --strata-url https://YOUR-STRATA-CONCENTRATOR-HOST \
  --stability-sec 15
```
Confirm the script prints `Classification: physical-device` and writes `adb-evidence-physical-device-*.json`, `.md`, and redacted `logcat-*.txt` into `./verification-reports/adb/`.

> **Security Note:** Never pass Bearer tokens or `SE v1` passphrases on the command line or in tester notes.

### Step 3 — Execute Two-Device End-to-End Verification (Device 1 → Strata → Device 2)
1. **Start Strata Concentrator & Device 1:** Establish a Strata session (note the `Strata URL`, 16-char hex `CID`, `Stream ID` in `2–9`, receiver `Bearer Token`, and shared `SE v1` passphrase). Begin streaming semantic `SL` keyframes, `SD` deltas, and `SA` survival audio.
2. **Connect Device 2 (Independent SemantLink APK):**
   - Open **SemantLink** on Device 2 → **Receiver** view → **Direct Strata `/ws/strata` (Device 2)**.
   - Enter the Strata URL, CID, Stream ID, Bearer Token (held in memory only), and shared `SE v1` passphrase.
   - Tap **Connect** and confirm status switches to `DIRECT STRATA · #<streamId>`.
3. **Verify Core Operations:**
   - Confirm **Local `SE v1`** counter increments with `0 GCM fail`.
   - Confirm **Visual State** shows live `SL` keyframe + `SD` delta reconstruction and **Live Decoded Visual Feed** renders cleanly.
   - Speak/trigger an `SA` survival-audio event on Device 1 and verify offline audio decode/playback on Device 2.
   - Tap **Request Keyframe (PLI)** and confirm Device 1 / Strata responds with a fresh `SL` keyframe.
   - Briefly toggle Airplane Mode / Wi-Fi on Device 2 for 5 seconds, restore network, confirm auto-reconnect, then tap **Sync Cursor** to verify missed-frame HTTP fallback.
   - **Independence Test:** Disconnect or close Device 1 completely. Confirm Device 2 stays connected to `/ws/strata`, keeps rendering cached state, handles manual cursor sync cleanly, and does not crash.
4. **Export Evidence:**
   - Tap **Two-Device Verify Mode** in Device 2.
   - Set **Evidence Classification** to `physical-device`, enter your handle, exact phone model & Android version, active radios, and check **Device 1 disconnected while Device 2 stayed live** once observed.
   - Tap **Export JSON Report** (and optionally **Copy Markdown**).
5. **Submit Evidence:** Attach both the ADB JSON/Markdown files and the exported Two-Device JSON report to a GitHub Issue labeled `physical-verification`.

---

## 4. Physical Hardware Tests Still Awaiting External Hardware

The following tests **cannot** be satisfied by simulated Node tests, GitHub Actions CI, or Android emulators and remain explicitly `awaiting-physical-hardware`:

| ID | Scope | Test | Required Physical Hardware |
|---|---|---|---|
| `HW-01` | `strata01` | Dual Physical Radio Socket Pinning (Wi-Fi + 5G/LTE) | Physical Android 10+ handset with active SIM + separate Wi-Fi AP |
| `HW-02` | `strata01` | Real Carrier Link Drop & Zero-Interruption Handoff Measurement | Physical Android handset (Wi-Fi + Cellular) + live Strata concentrator |
| `HW-03` | `strata01` | Android `StrataVpnService` TUN Routing, OS Consent & Doze Survival | Unrooted stock Android phone |
| `HW-04` | `strata01` | Android 15+ Satellite NTN (`TRANSPORT_SATELLITE`) Detection | Physical Android 15+ phone with carrier/OEM NTN support |
| `HW-05` | `cross-repo` | True Two-Device Physical E2E (Device 1 Strata → Concentrator → Device 2 SemantLink) | Two separate physical devices on independent networks |
| `HW-06` | `semantlink-v2` | Physical Android Device 2 APK 15-Minute Stability, `StrataBondPlugin` Radio Check, Local `SE v1` Latency & Offline TTS | Physical Android 10+ phone running `SemantLink-device2-verify-debug.apk` |

---

## 5. Free, Legitimate Android Developer Communities & Volunteer Testing Channels

To recruit genuine multi-device physical testers at **$0 cost** (no paid device farms or subscriptions):

1. **GitHub Discussions & Releases Tester Call (Direct, Zero Cost)**
   - Publish tagged GitHub Releases with the CI-built APK, `SHA256SUMS.txt`, and `adb-verify-device.sh`, paired with a GitHub Issue template asking contributors to paste the redacted JSON/Markdown verification reports.
2. **Reddit Closed-Testing & Android Dev Communities (Free Peer Exchange)**
   - `r/AndroidClosedTesting` and `r/TestersCommunity` (peer-to-peer mutual testing; strictly follow community rules and provide clear SHA-256 + open-source build transparency).
   - `r/androiddev` weekly feedback / showcase threads (for architecture & networking feedback from Android engineers).
3. **XDA Developers Forums (Free Hardware-Enthusiast Testing)**
   - Post in the *Android Software and Hacking General* or *Android Apps and Games* testing sections; XDA volunteers routinely have diverse dual-SIM, multi-OEM, and Android 14/15 handsets and are comfortable running `adb`.
4. **F-Droid / FOSS Mobile Communities (Free Open-Source Testing)**
   - F-Droid Forum (`forum.f-droid.org`) and Matrix/Lemmy FOSS Android communities — ideal for open-source verification because reproducible GitHub Actions APK builds and zero-telemetry design align with FOSS norms.
5. **Local Free Android Studio Emulator (Pre-Screening Only — Never Physical Proof)**
   - Android Studio + official Google Android Virtual Device (AVD) images are 100% free locally for catching UI/JNI/permission regressions before asking human volunteers for physical device time. Always tag AVD output as `emulator`.
