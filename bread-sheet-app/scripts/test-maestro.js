#!/usr/bin/env node
'use strict';

/**
 * TICKET-P9-003 — self-provisioning Maestro E2E runner for the native
 * camera/scan flows (`e2e/maestro/*.yaml`).
 *
 * The reviewer's test matrix runs `npm --prefix bread-sheet-app run test:maestro`
 * conditionally for tickets whose diff touches camera/scan code, so this script
 * must be a single, repeatable command: it resolves every prerequisite (Android
 * SDK, JDK, AVD, Maestro CLI), boots a headless emulator, builds + installs the
 * debug APK, starts Metro, runs the Maestro flows, and tears everything down —
 * no per-run manual setup. Each prerequisite failure exits with a distinct,
 * actionable message (exit code 2) instead of a confusing downstream crash.
 *
 * Environment overrides (all optional):
 *   ANDROID_HOME / ANDROID_SDK_ROOT   where the SDK lives (else probed)
 *   JAVA_HOME                         JDK 17+ for the Gradle build (else probed)
 *   MAESTRO_AVD                       AVD name to use/create (default breadsheet-e2e)
 *   MAESTRO_SYSTEM_IMAGE              system image to install if none present
 *   MAESTRO_INSTALL=1                 opt IN to auto-installing the Maestro CLI
 *                                     (`curl … | bash`); off by default
 *   MAESTRO_METRO_PORT                Metro port (default 8081)
 *   MAESTRO_FLOW                      run a single flow file instead of e2e/maestro
 *   MAESTRO_SKIP_ENV_CHECK=1          don't require bread-sheet-app/.env
 *   MAESTRO_PREREQS_ONLY=1            resolve prerequisites, then exit 0 without
 *                                     booting/building (a fast machine check)
 *   MAESTRO_APK=<path>                install this prebuilt debug APK instead of
 *                                     running prebuild + Gradle (a missing file, or
 *                                     one without the AVD's ABI, is a hard error)
 *   MAESTRO_APK_OUT=<path>            copy the APK here after a successful build
 *                                     (CI caches it under a native fingerprint)
 *   MAESTRO_GRADLE_TIMEOUT_MS / MAESTRO_BOOT_TIMEOUT_MS / MAESTRO_METRO_TIMEOUT_MS
 *
 * Prerequisites for a full run: JDK 17+, an Android SDK with emulator +
 * platform-tools + a system image (cmdline-tools for AVD creation), network
 * access for Maestro's install script and Gradle's first build, and a reachable
 * Supabase project via `bread-sheet-app/.env` (guest sign-in + product lookup —
 * the same prerequisite the Playwright specs document). On a machine without
 * those, the script reports exactly which one is missing and how to fix it.
 */

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
// The monorepo root — one level up from bread-sheet-app/. qa-output/ (below) is a sibling of
// bread-sheet-app/, server/ and terraform/, not nested inside the app package, so it reads as
// a run record for the whole ticket rather than app-only output.
const REPO_ROOT = path.resolve(ROOT, '..');
const APP_ID = 'com.breadsheetexpo.breadsheet';
const DEFAULT_AVD = 'breadsheet-e2e';

/**
 * The CPU ABI family a host actually runs, derived from Node's own `os.arch()` — never
 * hardcoded. An Apple Silicon Mac is `arm64`: an x86_64 system image boots there only under
 * Rosetta translation (slow, and not what Android Studio installs by default), while an
 * arm64-v8a image runs natively. Picking the wrong family by default would have this script
 * try to install or boot an image nobody asked for on half its target machines.
 */
function abiForArch(arch) {
  if (arch === 'arm64') return 'arm64-v8a';
  if (arch === 'x64') return 'x86_64';
  return null; // unknown host arch — callers fall back to "build/accept everything"
}

/** The system image this script installs/boots by default, for whichever arch is actually asked. */
function defaultSystemImage(arch) {
  const abi = abiForArch(arch) || 'x86_64'; // unknown arch: keep the historical default
  return `system-images;android-35;google_apis;${abi}`;
}

const HOST_ABI = abiForArch(os.arch());
const PREFERRED_SYSTEM_IMAGE = process.env.MAESTRO_SYSTEM_IMAGE || defaultSystemImage(os.arch());
const METRO_PORT = process.env.MAESTRO_METRO_PORT || '8081';
const METRO_STATUS_URL = `http://localhost:${METRO_PORT}/status`;
const BOOT_TIMEOUT_MS = Number(process.env.MAESTRO_BOOT_TIMEOUT_MS || 5 * 60 * 1000);
const METRO_TIMEOUT_MS = Number(process.env.MAESTRO_METRO_TIMEOUT_MS || 2 * 60 * 1000);
const GRADLE_TIMEOUT_MS = Number(process.env.MAESTRO_GRADLE_TIMEOUT_MS || 40 * 60 * 1000);

const AVD_NAME = process.env.MAESTRO_AVD || DEFAULT_AVD;
/**
 * Where AVDs live, pinned for every tool that touches them. Read per call, not captured at
 * import, so ANDROID_AVD_HOME stays a live override.
 *
 * `avdmanager` and `emulator` do NOT agree on where to look by default: avdmanager writes to
 * $ANDROID_SDK_HOME/.android/avd while the emulator searches $ANDROID_SDK_HOME/avd, so on any
 * machine with ANDROID_SDK_HOME set (GitHub's hosted runners among them) creation reports
 * success and the boot then fails with "Unknown AVD name". Both consult ANDROID_AVD_HOME
 * first, so setting it explicitly makes them agree.
 */
function avdHome() {
  return process.env.ANDROID_AVD_HOME || path.join(os.homedir(), '.android', 'avd');
}
const FLOWS_DIR = path.join(ROOT, 'e2e', 'maestro');
const ARTIFACTS_DIR = path.join(FLOWS_DIR, 'artifacts');
const ENV_FILE = path.join(ROOT, '.env');
const ANDROID_DIR = path.join(ROOT, 'android');
const DEBUG_APK = path.join(ANDROID_DIR, 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk');
// Records the app.json/package.json fingerprint android/ was generated from. Lives inside
// android/, which is gitignored, so it is regenerated with the project it describes.
const PREBUILD_STAMP = path.join(ANDROID_DIR, '.breadsheet-prebuild');

function log(...args) {
  console.log('[test:maestro]', ...args);
}

function warn(...args) {
  console.warn('[test:maestro] WARN:', ...args);
}

/**
 * A prerequisite/step failure. Thrown rather than `process.exit`ed: exiting from
 * deep inside the run skips `main`'s `finally`, which is what tears down the
 * headless emulator and Metro — a failed run must not leave either orphaned.
 */
class RunnerError extends Error {
  constructor(message, code = 2) {
    super(message);
    this.name = 'RunnerError';
    this.code = code;
  }
}

function fail(message, code = 2) {
  throw new RunnerError(message, code);
}

/** Non-blocking sleep — yields to the event loop, so a signal handler registered via
 * `process.on('SIGINT'/'SIGTERM', ...)` still runs on schedule even mid-wait. Every retry/poll
 * loop that can run for minutes (the emulator boot wait, the Metro wait) must use this, not
 * `Atomics.wait`: that blocks the whole JS thread, including signal delivery, so a poll loop
 * built on it makes Ctrl-C a no-op until the loop's own deadline or success condition ends it —
 * up to the full multi-minute boot timeout. */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Run a short-lived command to completion, returning { status, stdout, stderr }. */
function runSync(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    env: { ...process.env, ...opts.env },
    cwd: opts.cwd || ROOT,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  return {
    status: res.status,
    stdout: (res.stdout || '').trim(),
    // `java -version` writes to stderr on every JDK ≤ 8 and most later ones.
    stderr: (res.stderr || '').trim(),
  };
}

/** Run a long-lived command, streaming output, resolving { code, signal }. */
function runStreaming(cmd, args, { cwd = ROOT, env = {}, timeoutMs = Infinity } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    const timer =
      timeoutMs === Infinity
        ? null
        : setTimeout(() => {
            log(`timed out after ${timeoutMs}ms, killing ${cmd}`);
            child.kill('SIGKILL');
          }, timeoutMs);
    child.on('close', (code, signal) => {
      if (timer) clearTimeout(timer);
      resolve({ code, signal });
    });
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      log(`failed to spawn ${cmd}: ${err.message}`);
      resolve({ code: 127, signal: null });
    });
  });
}

function httpGet(url) {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve(body));
    });
    req.on('error', () => resolve(null));
    req.setTimeout(2000, () => {
      req.destroy();
      resolve(null);
    });
  });
}

// ─── Prerequisite resolution ─────────────────────────────────────────────────

/** Cores this process may actually use — cgroup-aware where Node exposes it. */
function cpuCount() {
  return typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
}

/**
 * Whether to run the Gradle build concurrently with the emulator boot.
 *
 * Four is the smallest count where a cold React Native build reliably leaves enough CPU for
 * an emulator to reach `sys.boot_completed`. `MAESTRO_OVERLAP_BUILD` forces the decision
 * either way (`1`/`0`) for a machine that disagrees with the heuristic.
 */
function canOverlapBuildAndBoot() {
  const forced = process.env.MAESTRO_OVERLAP_BUILD;
  if (forced === '1') return true;
  if (forced === '0') return false;
  return cpuCount() >= 4;
}

/**
 * Candidate Android SDK install directories, in probe order. Pure given `platform`/`homedir`
 * so the macOS branch (`~/Library/Android/sdk` — Android Studio's own default on macOS,
 * distinct from the Linux `~/Android/Sdk`) is unit-testable without a real Mac.
 */
function androidSdkCandidates(platform, homedir) {
  const common = [
    path.join(homedir, 'Android', 'Sdk'), // Android Studio default on Linux
    '/usr/local/lib/android/sdk', // GitHub-hosted runners
    '/usr/local/android-sdk',
    '/opt/android-sdk',
    '/opt/android/sdk',
  ];
  if (platform === 'darwin') {
    // Android Studio's default on macOS. Listed first among the implicit guesses — a machine
    // with Android Studio installed almost certainly has the SDK here, not under a Linux path.
    return [path.join(homedir, 'Library', 'Android', 'sdk'), ...common];
  }
  return common;
}

function resolveAndroidSdk() {
  const candidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    ...androidSdkCandidates(os.platform(), os.homedir()),
  ].filter(Boolean);

  // A *partial* SDK is the common case and used to report identically to no SDK at all:
  // GitHub's ubuntu-24.04 image ships platform-tools but no emulator, so "Android SDK not
  // found" pointed at a directory that plainly existed. Name the missing component instead.
  const partial = [];
  for (const sdk of candidates) {
    const haveEmulator = fs.existsSync(path.join(sdk, 'emulator', 'emulator'));
    const haveAdb = fs.existsSync(path.join(sdk, 'platform-tools', 'adb'));
    if (haveEmulator && haveAdb) return sdk;
    if (haveEmulator || haveAdb) {
      const missing = haveAdb ? 'emulator' : 'platform-tools';
      const present = haveAdb ? 'platform-tools' : 'emulator';
      partial.push(`${sdk} (has ${present}, missing ${missing})`);
    }
  }
  fail(
    partial.length
      ? `Android SDK is incomplete: ${partial.join('; ')}. Install the missing package with ` +
          '`sdkmanager "emulator" "platform-tools"` — CI images commonly ship the SDK and ' +
          'platform-tools without the emulator.'
      : 'Android SDK not found. Set ANDROID_HOME (needs emulator/ and platform-tools/, ' +
          `e.g. ${os.platform() === 'darwin' ? '~/Library/Android/sdk' : '~/Android/Sdk'} from ` +
          'Android Studio). Install with ' +
          `\`sdkmanager "emulator" "platform-tools" "${PREFERRED_SYSTEM_IMAGE}"\` ` +
          'or via Android Studio → SDK Manager.'
  );
}

const MIN_JAVA_MAJOR = 17;
// Upper bound, and it is not optional. Measured on this project (Gradle 9.3.1, RN 0.86):
//   JDK 26 → 5 failures. AGP's JdkImageTransform runs the JDK's own `jlink` and fails on
//            every library module ("Execution failed for JdkImageTransform …
//            core-for-system-modules.jar"), plus both CMake configure tasks.
//   JDK 25 → 2 failures. jlink is fine; `:react-native-*:configureCMakeDebug` still dies on
//            "a restricted method in java.lang.System has been called" — the JDK 24+
//            native-access restriction.
//   JDK 21 → the newest AGP officially supports, and below the native-access change.
// A floor-only check waves all of that through: JDK 26 passed `>= 17` happily and then burnt
// 10m35s on a build that could not succeed, with five errors none of which were about the app.
const MAX_JAVA_MAJOR = Number(process.env.MAESTRO_MAX_JAVA || 21);

/** Major version from `java -version` output, or null if unparseable. */
function javaMajorVersion(output) {
  // openjdk version "21.0.3" / java version "1.8.0_401" / openjdk version "17"
  const match = /version "(\d+)(?:\.(\d+))?/.exec(output);
  if (!match) return null;
  const first = Number(match[1]);
  // 1.8.0_401 → major 8; anything from 9 on puts the major first.
  return first === 1 ? Number(match[2] || 0) : first;
}

/** Whether a JDK major version is one the Android Gradle Plugin can actually build with. */
function isUsableJavaMajor(major) {
  return Number.isInteger(major) && major >= MIN_JAVA_MAJOR && major <= MAX_JAVA_MAJOR;
}

/**
 * Every `java` under the distro's JVM directory, newest-looking last so the probe order
 * stays stable. Needed because a rolling-release distro commonly has several JDKs installed
 * with `default` pointing at the newest — which is exactly the one AGP cannot use. Without
 * this, an in-range JDK sitting right there in /usr/lib/jvm is invisible and the run dies
 * telling the user to install a JDK they already have.
 */
function systemJavaCandidates(
  roots = ['/usr/lib/jvm', '/usr/lib64/jvm', path.join(os.homedir(), '.jdks')],
  fsImpl = fs
) {
  const found = [];
  for (const root of roots) {
    let entries;
    try {
      entries = fsImpl.readdirSync(root);
    } catch {
      continue; // root absent — normal on macOS and minimal images
    }
    for (const entry of entries.sort()) {
      const java = path.join(root, entry, 'bin', 'java');
      if (fsImpl.existsSync(java)) found.push(java);
    }
  }
  return found;
}

/**
 * Every `java` under macOS's system JVM registry, `/Library/Java/JavaVirtualMachines` — the
 * layout `.jdk` bundles installed by Temurin/Oracle/etc use (`<name>.jdk/Contents/Home/bin/java`,
 * not the flat `<name>/bin/java` of `/usr/lib/jvm`). `fsImpl` is injected so this is testable
 * without a real Mac or real JDKs on disk.
 */
function macJvmCandidates(fsImpl = fs) {
  const root = '/Library/Java/JavaVirtualMachines';
  const found = [];
  let entries;
  try {
    entries = fsImpl.readdirSync(root);
  } catch {
    return found; // root absent — normal on a machine with only Homebrew/Android Studio JDKs
  }
  for (const entry of entries.sort()) {
    const java = path.join(root, entry, 'Contents', 'Home', 'bin', 'java');
    if (fsImpl.existsSync(java)) found.push(java);
  }
  return found;
}

/**
 * Homebrew prefixes to search for an `openjdk` formula. `/opt/homebrew` (Apple Silicon) and
 * `/usr/local` (Intel Mac, and a Linuxbrew install) cover the default installs; `~/.homebrew`
 * covers a non-admin, home-directory Homebrew some machines use instead of the system prefix.
 */
function homebrewPrefixes(homedir) {
  return ['/opt/homebrew', '/usr/local', path.join(homedir, '.homebrew')];
}

/**
 * `java` under every Homebrew `openjdk` / `openjdk@<N>` formula found in the given prefixes.
 * Homebrew's macOS bottle for `openjdk` nests a full `.jdk` bundle under `libexec`
 * (`opt/openjdk/libexec/openjdk.jdk/Contents/Home/bin/java`); the flatter `libexec/bin/java`
 * is also probed; it is not how the macOS bottle is laid out, but costs nothing to check and
 * protects against a formula that changes shape.
 */
function homebrewJavaCandidates(homedir, fsImpl = fs) {
  const found = [];
  for (const prefix of homebrewPrefixes(homedir)) {
    const optDir = path.join(prefix, 'opt');
    let entries;
    try {
      entries = fsImpl.readdirSync(optDir);
    } catch {
      continue; // no Homebrew at this prefix
    }
    for (const entry of entries.sort()) {
      if (!/^openjdk/.test(entry)) continue;
      for (const java of [
        path.join(optDir, entry, 'libexec', 'openjdk.jdk', 'Contents', 'Home', 'bin', 'java'),
        path.join(optDir, entry, 'libexec', 'bin', 'java'),
      ]) {
        if (fsImpl.existsSync(java)) found.push(java);
      }
    }
  }
  return found;
}

/**
 * Parses `/usr/libexec/java_home -V`'s output into an ordered list of JAVA_HOME directories.
 * That tool (not a filesystem scan) is how macOS itself tracks every installed JDK, including
 * ones registered outside `/Library/Java/JavaVirtualMachines` (e.g. via a package that calls
 * `java_home`'s registration API) — `-V` writes one line per JVM to stderr, each ending in its
 * home path, plus a trailing default-path line on stdout; both are accepted here since either
 * is a valid JAVA_HOME and the duplicate is deduplicated.
 */
function parseJavaHomeDashV(output) {
  const paths = [];
  for (const line of (output || '').split('\n')) {
    const match = /(\/\S+)\s*$/.exec(line.trim());
    if (match) paths.push(match[1]);
  }
  return [...new Set(paths)];
}

/** Invokes `/usr/libexec/java_home -V` (macOS only) and resolves it to candidate `java` paths. */
function javaHomeDashVCandidates() {
  if (os.platform() !== 'darwin') return [];
  try {
    const res = runSync('/usr/libexec/java_home', ['-V']);
    return parseJavaHomeDashV(`${res.stderr}\n${res.stdout}`).map((home) => path.join(home, 'bin', 'java'));
  } catch {
    return [];
  }
}

/**
 * The full, ordered list of `java` paths to probe — everything `resolveJava()` tries before
 * giving up. Pure given its inputs (`fsImpl` injected), so the macOS-arm64 and
 * macOS-with-no-JDK cases are testable without touching the real filesystem: `platform`
 * switches in the macOS-only sources (`/Library/Java/JavaVirtualMachines`, Homebrew, Android
 * Studio's `.app` bundle), `homedir` and `env` thread through unchanged, and an `fsImpl` that
 * finds nothing produces the same "nothing on this machine" list a bare Mac would.
 *
 * `/usr/libexec/java_home -V` is deliberately NOT included here: it is a real subprocess call,
 * not a filesystem read, so it can't be driven by `fsImpl`. `resolveJava()` appends
 * `javaHomeDashVCandidates()` itself on darwin; `parseJavaHomeDashV` carries its own unit
 * coverage instead.
 */
function javaCandidateList(platform, homedir, env, fsImpl = fs) {
  const candidates = [
    env.JAVA_HOME && path.join(env.JAVA_HOME, 'bin', 'java'),
    'java', // relies on PATH
    ...systemJavaCandidates(undefined, fsImpl),
    ...(platform === 'darwin' ? macJvmCandidates(fsImpl) : []),
    ...(platform === 'darwin' ? homebrewJavaCandidates(homedir, fsImpl) : []),
    platform === 'linux' ? '/opt/android-studio/jbr/bin/java' : null,
    path.join(homedir, 'android-studio', 'jbr', 'bin', 'java'),
    '/Applications/Android Studio.app/Contents/jbr/Contents/Home/bin/java',
  ];
  return candidates.filter(Boolean);
}

/** Platform-appropriate install hint for the "no usable JDK" error. */
function javaInstallHint(platform) {
  if (platform === 'darwin') {
    return (
      'Install one (e.g. `brew install openjdk@21`) and either `brew link --force openjdk@21` ' +
      'or point JAVA_HOME at it: `export JAVA_HOME="$(/usr/libexec/java_home -v 21)"`. Android ' +
      "Studio's own bundled JDK (Android Studio → Settings → Build Tools → Gradle → Gradle JDK) " +
      'also works if it is 17–21.'
    );
  }
  return (
    'Install one (e.g. `pacman -S jdk21-openjdk` / `apt install openjdk-21-jdk`) and point ' +
    'JAVA_HOME at it.'
  );
}

function resolveJava() {
  const candidates = [
    ...javaCandidateList(os.platform(), os.homedir(), process.env),
    ...javaHomeDashVCandidates(),
  ];

  const rejected = [];
  for (const java of candidates) {
    try {
      const res = runSync(java, ['-version']);
      if (res.status !== 0) continue;
      // A JDK that runs but is too old fails 30 minutes later inside Gradle with
      // an unrelated-looking error; reject it here and keep probing instead.
      const major = javaMajorVersion(`${res.stderr}\n${res.stdout}`);
      if (major !== null && !isUsableJavaMajor(major)) {
        rejected.push(`${java} (Java ${major} — ${major < MIN_JAVA_MAJOR ? 'too old' : 'too new'})`);
        continue;
      }
      return java;
    } catch {
      // keep probing
    }
  }
  fail(
    `No JDK between ${MIN_JAVA_MAJOR} and ${MAX_JAVA_MAJOR} found — the Android Gradle Plugin ` +
      'needs one in that range to build the debug APK. ' +
      (rejected.length ? `Rejected: ${rejected.join(', ')}. ` : '') +
      `${javaInstallHint(os.platform())} Note a rolling-release distro and recent Android ` +
      'Studio may both ship a JDK too new for AGP, so "a JDK is installed" is not the same as ' +
      '"a usable JDK". Override the ceiling with MAESTRO_MAX_JAVA if your AGP supports a newer one.'
  );
}

function resolveMaestro() {
  const envMaestro = path.join(os.homedir(), '.maestro', 'bin', 'maestro');
  const onPath = (() => {
    try {
      return runSync('maestro', ['--version']).status === 0;
    } catch {
      return false;
    }
  })();

  if (onPath) return 'maestro';
  if (fs.existsSync(envMaestro)) return envMaestro;

  // Opt-IN, not opt-out: piping a remote script into bash is a supply-chain
  // surface, and this repo's convention is to fail fast and tell the user what
  // to run rather than to silently do it for them.
  if (process.env.MAESTRO_INSTALL !== '1') {
    fail(
      'Maestro CLI not installed. Install it with ' +
        '`curl -Ls "https://get.maestro.mobile.dev" | bash` (adds ~/.maestro/bin to PATH) ' +
        'then re-run. Set MAESTRO_INSTALL=1 to let this script run that installer for you.'
    );
  }
  log('Maestro CLI not found — MAESTRO_INSTALL=1, installing to ~/.maestro…');
  const res = runSync('bash', ['-c', 'curl -Ls "https://get.maestro.mobile.dev" | bash']);
  if (res.status !== 0 || !fs.existsSync(envMaestro)) {
    fail(
      'Maestro CLI install failed (network?). Install manually with ' +
        '`curl -Ls "https://get.maestro.mobile.dev" | bash` then re-run.'
    );
  }
  return envMaestro;
}

/**
 * The two values the flows need: they sign in as a guest and look up a product, so
 * the app must reach a Supabase project — the same prerequisite as `npm run test:e2e`.
 */
const REQUIRED_APP_ENV = ['EXPO_PUBLIC_SUPABASE_URL', 'EXPO_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY'];

/**
 * Accepts the credentials from the **process environment** or from `bread-sheet-app/.env`,
 * in that order.
 *
 * The environment route exists so a machine that runs the agentic dev team never has to
 * park a credentials file inside a worktree agents can read. These two particular values
 * are config rather than secrets — `EXPO_PUBLIC_*` is inlined into the client bundle, which
 * is why CI passes them as repo *variables* and not secrets (.github/workflows/test.yml) —
 * but the habit is what matters: the same worktree pattern applied to `server/.env` would be
 * handing over GEMINI_API_KEY and DATABASE_URL. Metro inherits this process's environment
 * (startMetro spawns without an `env` override), so exported vars reach the bundler with no
 * further plumbing.
 *
 * Half-configured is an error rather than a silent mix: with one var exported and the other
 * only in `.env`, the app still boots and the failure surfaces much later as an unexplained
 * auth error inside a flow.
 */
function ensureAppCredentials() {
  if (process.env.MAESTRO_SKIP_ENV_CHECK === '1') return;

  const fromEnv = REQUIRED_APP_ENV.filter((key) => (process.env[key] || '').trim() !== '');

  if (fromEnv.length === REQUIRED_APP_ENV.length) {
    log('Supabase credentials: from the process environment (no .env file needed)');
    return;
  }
  if (fromEnv.length > 0) {
    const missing = REQUIRED_APP_ENV.filter((key) => !fromEnv.includes(key));
    fail(
      `Only part of the Supabase config is exported: ${fromEnv.join(', ')} set, ` +
        `${missing.join(', ')} missing. Export both or neither — a half-set environment ` +
        'silently mixes with bread-sheet-app/.env and fails later, inside a flow.'
    );
  }

  if (!fs.existsSync(ENV_FILE)) {
    fail(
      'No Supabase config. The flows sign in as guest and look up a product, so they need a ' +
        'reachable Supabase project (same prerequisite as `npm run test:e2e`). Either export\n' +
        `  ${REQUIRED_APP_ENV.join(' and ')}\n` +
        'in your shell (preferred — nothing is written into the worktree), or copy ' +
        'bread-sheet-app/.env.example → .env and fill them in. ' +
        '(Set MAESTRO_SKIP_ENV_CHECK=1 to bypass.)'
    );
  }

  const contents = fs.readFileSync(ENV_FILE, 'utf8');
  for (const key of REQUIRED_APP_ENV) {
    if (!new RegExp(`^${key}=`, 'm').test(contents)) {
      fail(
        `${key} is missing from bread-sheet-app/.env and is not exported — guest sign-in and ` +
          'product lookup need it (same prerequisite as `npm run test:e2e`).'
      );
    }
  }
  log('Supabase credentials: from bread-sheet-app/.env');
}

// ─── AVD provisioning (acceptance criteria: no per-run manual setup) ──────────

function findAvdmanager(sdk) {
  const candidates = [
    path.join(sdk, 'cmdline-tools', 'latest', 'bin', 'avdmanager'),
    path.join(sdk, 'cmdline-tools', 'bin', 'avdmanager'),
    ...(fs.existsSync(path.join(sdk, 'cmdline-tools'))
      ? fs.readdirSync(path.join(sdk, 'cmdline-tools')).map((v) =>
          path.join(sdk, 'cmdline-tools', v, 'bin', 'avdmanager')
        )
      : []),
    path.join(sdk, 'tools', 'bin', 'avdmanager'),
  ];
  return candidates.find((c) => fs.existsSync(c));
}

function findSdkmanager(sdk) {
  const candidates = [
    path.join(sdk, 'cmdline-tools', 'latest', 'bin', 'sdkmanager'),
    ...(fs.existsSync(path.join(sdk, 'cmdline-tools'))
      ? fs.readdirSync(path.join(sdk, 'cmdline-tools')).map((v) =>
          path.join(sdk, 'cmdline-tools', v, 'bin', 'sdkmanager')
        )
      : []),
    path.join(sdk, 'tools', 'bin', 'sdkmanager'),
  ];
  return candidates.find((c) => fs.existsSync(c));
}

/** Installed x86_64 google_apis system images, newest API first. */
/**
 * Flavours we will boot, and the ones we refuse.
 *
 * Play-Store images are excluded deliberately, not overlooked: on
 * `android-37.1;google_apis_playstore_ps16k` Maestro's `inputText` hangs indefinitely —
 * measured at a 2m59s timeout with no error, while the identical flow passes in seconds on
 * `android-35;google_apis`. Play images are locked down in ways that break the IME
 * manipulation text entry depends on, so an emulator built from one cannot run this suite.
 *
 * This pairs with the API-directory match below: the two must be changed together. Widening
 * the match to accept a dotted API (`android-37.1`) *without* this exclusion would make a
 * Play-Store image selectable and walk straight back into that hang.
 */
const USABLE_IMAGE_FLAVORS = ['google_apis', 'default'];
const REJECTED_IMAGE_FLAVOR = /playstore/;

/**
 * Installed system images this suite can actually use for the given ABI, newest API first.
 * Defaults to `x86_64` (the historical, CI-relevant default) when called with no `abi` —
 * callers that care about the host's own architecture (`ensureAvd`, below) pass `HOST_ABI`
 * explicitly. The directory layout is identical for every ABI (`<api>/<flavor>/<abi>/`), so
 * this needed no logic change beyond no longer hardcoding the last path segment.
 */
function installedSystemImages(sdk, abi = 'x86_64') {
  const root = path.join(sdk, 'system-images');
  if (!fs.existsSync(root)) return [];
  const found = [];
  for (const apiDir of fs.readdirSync(root)) {
    // `android-35`, and also `android-37.1` — a dotted API directory is real (the
    // extension-level images use it) and the previous `\d+`-only match skipped it silently.
    const match = /^android-(\d+)(?:\.(\d+))?$/.exec(apiDir);
    if (!match) continue;
    const api = Number(match[1]) + (match[2] ? Number(match[2]) / 100 : 0);
    let flavors;
    try {
      flavors = fs.readdirSync(path.join(root, apiDir));
    } catch {
      continue;
    }
    for (const flavor of flavors) {
      if (REJECTED_IMAGE_FLAVOR.test(flavor)) continue;
      // Match `google_apis` and `google_apis_ps16k` alike, but never a *_playstore_* one.
      if (!USABLE_IMAGE_FLAVORS.some((usable) => flavor === usable || flavor.startsWith(`${usable}_`))) {
        continue;
      }
      if (fs.existsSync(path.join(root, apiDir, flavor, abi))) {
        found.push({ api, image: `system-images;${apiDir};${flavor};${abi}` });
      }
    }
  }
  found.sort((a, b) => b.api - a.api);
  return found;
}

/**
 * Names of the AVDs on this machine.
 *
 * Discovery goes through `emulator -list-avds`, NOT `avdmanager list avd`:
 * `emulator` ships in every SDK that can boot anything, needs no cmdline-tools
 * and no JDK, whereas `avdmanager` is a cmdline-tools component that plenty of
 * Android Studio installs simply don't have. Reading the AVD list through the
 * tool that might be missing is what made this script refuse AVDs that exist.
 * `avdmanager` is still used, but only to *create* one.
 */
function listExistingAvds(sdk) {
  const names = new Set();
  try {
    const { status, stdout } = runSync(path.join(sdk, 'emulator', 'emulator'), ['-list-avds'], {
      env: { ANDROID_AVD_HOME: avdHome() },
    });
    if (status === 0) {
      for (const line of stdout.split('\n')) {
        const name = line.trim();
        // The emulator prints occasional notices ("INFO |…") on the same stream.
        if (name && !name.includes(' ') && !name.startsWith('INFO')) names.add(name);
      }
    }
  } catch {
    // fall through to the on-disk scan
  }

  // Secondary source: the AVD home directory. Covers an emulator binary that
  // refuses to run (e.g. missing KVM permissions) but a perfectly listable AVD.
  try {
    for (const entry of fs.readdirSync(avdHome())) {
      if (entry.endsWith('.ini')) names.add(entry.slice(0, -'.ini'.length));
    }
  } catch {
    // no AVD home — nothing to add
  }

  return [...names];
}

/**
 * The CPU ABI of an AVD, read from its own config.
 *
 * React Native builds every ABI in gradle.properties' reactNativeArchitectures by default
 * (armeabi-v7a, arm64-v8a, x86, x86_64) — four CMake/NDK compilations of every native module,
 * of which an emulator can execute exactly one. Building only the ABI we are about to boot is
 * the single biggest saving available here: a cold CI build measured 16m46s with all four.
 *
 * Derived, never assumed. ensureAvd() falls back to whatever AVD exists when its preferred one
 * is absent, so on an ARM host that is arm64-v8a; hardcoding x86_64 would produce an APK with
 * no usable native libraries, which installs happily and then crashes on launch. When the ABI
 * cannot be read we build all of them: slow and correct beats fast and broken.
 */
/** ABIs Gradle accepts in reactNativeArchitectures, and the only values avdAbi may return. */
const KNOWN_ABIS = ['x86_64', 'x86', 'arm64-v8a', 'armeabi-v7a'];

/**
 * An Android .ini file as key → value, or null when there is no readable file.
 *
 * Split on the first `=` rather than matched with a `^key=(.+)$` pattern per key, because the
 * two writers that touch these files disagree on spacing: `avdmanager` writes `abi.type=x86_64`
 * when it creates the AVD, while the emulator's own INI writer pads it — `hw.cpu.arch = x86_64`,
 * as any booted AVD's hardware-qemu.ini shows. An unpadded pattern reads the freshly created
 * config and silently misses a rewritten one, which is what made the cache-restored AVD on CI
 * report no ABI at all and fall back to building every architecture. Trimming both halves
 * accepts either spelling, and drops a trailing \r for free.
 */
function readIni(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const values = new Map();
  for (const line of text.split('\n')) {
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    // First writing wins: these files are appended to, never rewritten in place.
    if (key && !key.startsWith('#') && !values.has(key)) values.set(key, line.slice(eq + 1).trim());
  }
  return values;
}

/** `hw.cpu.arch` is coarser than Gradle's spelling ("arm64", not "arm64-v8a"). */
const CPU_ARCH_TO_ABI = { x86_64: 'x86_64', x86: 'x86', arm64: 'arm64-v8a', arm: 'armeabi-v7a' };

/**
 * Where an AVD records its ABI, most precise first.
 *
 * `abi.type` is the obvious key and cannot be relied on alone. `image.sysdir.1` is the better
 * fallback of the config keys because its last path segment is the ABI spelled exactly as
 * Gradle wants it. `hardware-qemu.ini` is last and matters most for CI: the emulator writes it
 * on every boot, so it is always present in an AVD restored from cache — the one case where
 * config.ini has proven unreliable.
 */
const ABI_SOURCES = [
  { file: 'config.ini', key: 'abi.type', parse: (value) => value },
  {
    file: 'config.ini',
    key: 'image.sysdir.1',
    parse: (value) => value.replace(/\/+$/, '').split('/').pop(),
  },
  { file: 'config.ini', key: 'hw.cpu.arch', parse: (value) => CPU_ARCH_TO_ABI[value] || null },
  { file: 'hardware-qemu.ini', key: 'hw.cpu.arch', parse: (value) => CPU_ARCH_TO_ABI[value] || null },
];

function avdAbi(name) {
  const home = avdHome();
  let dir = path.join(home, `${name}.avd`);
  // The .ini beside the .avd directory may point somewhere else entirely.
  const pointed = readIni(path.join(home, `${name}.ini`))?.get('path');
  if (pointed) dir = pointed;

  const parsed = new Map();
  const read = (file) => {
    if (!parsed.has(file)) parsed.set(file, readIni(path.join(dir, file)));
    return parsed.get(file);
  };

  const tried = [];
  for (const { file, key, parse } of ABI_SOURCES) {
    const ini = read(file);
    if (!ini) {
      tried.push(`${file} (unreadable)`);
      continue;
    }
    const raw = ini.get(key);
    if (raw === undefined) {
      tried.push(`${file}:${key} (absent)`);
      continue;
    }
    const abi = parse(raw);
    if (abi && KNOWN_ABIS.includes(abi)) return abi;
    tried.push(`${file}:${key}="${raw}" (unrecognised)`);
  }

  // Reported rather than swallowed, and with the keys the config *does* carry: this fell back
  // silently on CI, and the fallback builds every architecture — correct, but several times
  // slower, and indistinguishable from success in a green run. The key sample is what makes a
  // repeat failure diagnosable from the CI log alone, without another round-trip.
  const config = read('config.ini');
  const sample = config ? ` — config.ini carries ${[...config.keys()].slice(0, 8).join(', ')}` : '';
  warn(
    `could not read the ABI of AVD "${name}" in ${dir}: ` +
      `${[...new Set(tried)].join(', ')}${sample}`
  );
  return null;
}

/**
 * Returns the name of the AVD to boot, creating one if necessary. `javaHome` is
 * passed through to avdmanager/sdkmanager — both are java launchers and would
 * fail with a bare "java not found" on machines where the JDK is only reachable
 * via JAVA_HOME (e.g. the Android Studio JBR).
 */
function ensureAvd(sdk, javaHome) {
  const avdmanager = findAvdmanager(sdk);
  // Every AVD tool gets the same home — see avdHome(). Creating it up front matters on a
  // fresh machine: avdmanager will happily create the AVD elsewhere if this path is absent.
  fs.mkdirSync(avdHome(), { recursive: true });
  const toolEnv = { ANDROID_AVD_HOME: avdHome(), ...(javaHome ? { JAVA_HOME: javaHome } : {}) };
  const existing = listExistingAvds(sdk);

  // Reuse the requested AVD if it already exists (the "no per-run setup" happy
  // path once one has been created).
  if (existing.includes(AVD_NAME)) {
    log(`using existing AVD "${AVD_NAME}"`);
    return AVD_NAME;
  }

  // An explicitly requested AVD that doesn't exist is a typo, not a cue to boot
  // something else.
  if (process.env.MAESTRO_AVD) {
    fail(
      `MAESTRO_AVD="${AVD_NAME}" does not exist. AVDs found: ` +
        `${existing.length ? existing.join(', ') : '(none)'}.`
    );
  }

  if (!avdmanager) {
    // No cmdline-tools → cannot create an AVD. Fall back to any existing AVD so
    // a machine that already has one (e.g. via Android Studio) still works.
    if (existing.length > 0) {
      warn(`avdmanager not found under ${sdk}/cmdline-tools — reusing existing AVD ` +
        `"${existing[0]}" instead of creating "${AVD_NAME}". Install cmdline-tools ` +
        '(`sdkmanager "cmdline-tools;latest"`) for full self-provisioning, or set ' +
        'MAESTRO_AVD to pick a specific one.');
      return existing[0];
    }
    fail(
      `No AVD named "${AVD_NAME}" and no avdmanager under ${sdk} to create one. ` +
        'Install Android cmdline-tools (`sdkmanager "cmdline-tools;latest"`) and re-run.'
    );
  }

  const sdkmanager = findSdkmanager(sdk);
  // HOST_ABI, not a hardcoded 'x86_64': on an Apple Silicon host this looks for arm64-v8a
  // images, the family Android Studio actually installs there — an x86_64 image would only
  // run under Rosetta translation, which is not what "self-provisioning" should reach for.
  const installed = installedSystemImages(sdk, HOST_ABI || 'x86_64');

  // Pick an installed image, else install one via sdkmanager (network needed).
  let image = installed.find((i) => i.image === PREFERRED_SYSTEM_IMAGE)?.image;
  if (!image && installed.length > 0) {
    warn(`${PREFERRED_SYSTEM_IMAGE} not installed — using ${installed[0].image}`);
    image = installed[0].image;
  }
  if (!image) {
    if (!sdkmanager) {
      fail(
        `No Android system image installed and no sdkmanager to install one. ` +
          `Install "${PREFERRED_SYSTEM_IMAGE}" via Android Studio or cmdline-tools.`
      );
    }
    log('accepting SDK licenses…');
    runSync('bash', ['-c', `yes | "${sdkmanager}" --licenses > /dev/null 2>&1`], {
      env: { ...toolEnv, ANDROID_HOME: sdk },
    });
    log(`installing ${PREFERRED_SYSTEM_IMAGE} (first run downloads ~1 GB)…`);
    const res = runSync(sdkmanager, [PREFERRED_SYSTEM_IMAGE], {
      env: { ...toolEnv, ANDROID_HOME: sdk },
    });
    if (res.status !== 0) {
      fail(`sdkmanager failed to install ${PREFERRED_SYSTEM_IMAGE} (network?).`);
    }
    image = PREFERRED_SYSTEM_IMAGE;
  }

  log(`creating AVD "${AVD_NAME}" (${image})…`);
  const create = runSync('bash', [
    '-c',
    `echo no | "${avdmanager}" create avd -n "${AVD_NAME}" -k "${image}" -d pixel_7 --force`,
  ], { env: toolEnv });
  if (create.status !== 0) {
    fail(`avdmanager failed to create "${AVD_NAME}".`);
  }
  log(`AVD "${AVD_NAME}" ready`);
  return AVD_NAME;
}

// ─── Emulator lifecycle ───────────────────────────────────────────────────────

/**
 * adb, always pinned to one device. Every call after the emulator is up passes
 * `serial`; without `-s` a second attached device or emulator (a phone plugged
 * in, a leftover emulator from an aborted run) makes every command ambiguous —
 * adb then errors out, or worse, wipes app data on the wrong device.
 */
function adb(sdk, args, serial = null) {
  const prefix = serial ? ['-s', serial] : [];
  return runSync(path.join(sdk, 'platform-tools', 'adb'), [...prefix, ...args]);
}

/** Serial numbers adb currently lists, in any state. */
function listDeviceSerials(sdk) {
  try {
    const { status, stdout } = adb(sdk, ['devices']);
    if (status !== 0) return [];
    return stdout
      .split('\n')
      .slice(1) // "List of devices attached"
      .map((line) => line.trim().split(/\s+/)[0])
      .filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * A log file descriptor a child can be spawned onto. Truncates (`'w'`, not `'a'`) — these logs
 * are read per run (console pointer, and copied into qa-output/<timestamp>/), and an append
 * mode here meant a crashed run's emulator.log still held every earlier run's boot log too, so
 * "the log for this run" actually meant "scroll to the bottom".
 *
 * Deliberately `openSync` and not `fs.createWriteStream`: a WriteStream opens
 * its file asynchronously, so its `fd` is still `null` on the next line and
 * `spawn` rejects it with `ERR_INVALID_ARG_VALUE: The argument 'stdio' is
 * invalid`. That crashed the runner the moment it tried to boot the emulator.
 */
function openLogFd(name) {
  return fs.openSync(path.join(ARTIFACTS_DIR, name), 'w');
}

/**
 * Empties `emulator.log`/`metro.log` at the very start of a run, before anything decides
 * whether it will even write to them this time. Covers the case `openLogFd` alone cannot: a
 * run that reuses an already-running emulator never calls `bootEmulator()` (so `emulator.log`
 * is never reopened), and without this, a stale boot log from a previous own-boot run would
 * still sit there and get copied into this run's qa-output as if it were current.
 */
function resetArtifactLogs() {
  for (const name of ['emulator.log', 'metro.log']) {
    try {
      fs.writeFileSync(path.join(ARTIFACTS_DIR, name), '');
    } catch {
      // first run — nothing to clear yet
    }
  }
}

/**
 * The emulator's `-gpu` mode for a headless boot. `swiftshader_indirect` (pure software
 * rendering) is what CI needs — a GitHub runner has no GPU to speak of — but it is also known
 * to hang or render incorrectly on an arm64-v8a system image running headless on Apple Silicon
 * (the host has a real GPU the guest could use instead). `auto` lets the emulator pick its own
 * best headless-capable backend there — Apple's hardware acceleration via ANGLE/Metal when
 * available, falling back to software otherwise — instead of forcing a known-bad combination.
 * `MAESTRO_EMULATOR_GPU` overrides either default outright for a machine that disagrees.
 */
function gpuModeForPlatform(platform, override) {
  if (override) return override;
  return platform === 'darwin' ? 'auto' : 'swiftshader_indirect';
}

function bootEmulator(sdk, avd) {
  const emulator = path.join(sdk, 'emulator', 'emulator');
  log(`booting emulator "-avd ${avd}" (headless) from ${avdHome()}…`);

  const args = [
    '-avd', avd,
    '-no-window',       // headless — safe for CI and for the reviewer's machine
    '-no-audio',
    '-no-boot-anim',
    '-no-snapshot',     // deterministic cold boot every run
    '-gpu', gpuModeForPlatform(os.platform(), process.env.MAESTRO_EMULATOR_GPU),
    '-camera-back', 'virtualscene', // the scan tab renders a scene instead of black
    ...(process.env.MAESTRO_EMULATOR_ARGS ? process.env.MAESTRO_EMULATOR_ARGS.split(' ') : []),
  ];

  const logFd = openLogFd('emulator.log');
  const child = spawn(emulator, args, {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    // Same AVD home the AVD was created in. Inheriting the ambient environment is what let
    // avdmanager and the emulator disagree: creation succeeded, the boot then reported
    // "Unknown AVD name [breadsheet-e2e]" and sat there until the boot timeout.
    env: { ...process.env, ANDROID_AVD_HOME: avdHome() },
  });
  child.unref();
  return child;
}

/**
 * Waits for the emulator we just started and returns its serial.
 *
 * `preexisting` is the serial list from before the boot, so a device that was
 * already attached is never mistaken for ours. Deliberately not
 * `adb wait-for-device`: that call has no timeout, so an emulator that dies
 * during boot hangs the runner forever instead of failing at BOOT_TIMEOUT_MS.
 */
async function waitForBoot(sdk, preexisting = []) {
  log('waiting for device…');
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  let serial = null;

  while (Date.now() < deadline) {
    if (!serial) {
      const fresh = listDeviceSerials(sdk).filter(
        (s) => s.startsWith('emulator-') && !preexisting.includes(s)
      );
      if (fresh.length > 0) {
        serial = fresh[0];
        log(`device attached: ${serial}`);
      }
    }
    if (serial) {
      try {
        const { stdout } = adb(sdk, ['shell', 'getprop', 'sys.boot_completed'], serial);
        if (stdout.trim() === '1') {
          const { stdout: api } = adb(
            sdk, ['shell', 'getprop', 'ro.build.version.sdk'], serial
          );
          log(`device booted (API ${api.trim() || 'unknown'})`);
          return serial;
        }
      } catch {
        // adb not ready yet
      }
    }
    // `await sleep(...)`, never a blocking wait: this loop runs for the whole boot — up to
    // BOOT_TIMEOUT_MS, 5-10 minutes in practice — and a blocking sleep here was what made
    // Ctrl-C during boot a no-op (see sleep()'s comment).
    await sleep(5000);
  }

  fail(
    `emulator did not ${serial ? 'finish booting' : 'attach to adb'} within ` +
      `${BOOT_TIMEOUT_MS / 1000}s (see e2e/maestro/artifacts/emulator.log).`
  );
}

// ─── Reusing an already-running emulator ──────────────────────────────────────
//
// A developer running this on a Mac typically already has an emulator open — started by hand
// from Android Studio, as this script cannot assume cmdline-tools or an AVD of its own choosing
// exist there. Booting a *second* one on top of it is wasteful at best (two emulators fighting
// over cores and RAM) and confusing at worst (which one did the flows run on?); it also means
// this script becomes a thing that shuts down an emulator a human is using for something else.
// So: look for one already booted first, and only create/boot our own when none is found.

/**
 * Serials of every ALREADY-BOOTED emulator currently attached. Filtered to `emulator-*`
 * serials only — a physical phone's serial never matches that prefix, and this script must
 * never pick one to install onto, reuse, or otherwise touch without a human plugging in and
 * explicitly running it against that specific device (which no flag here offers).
 */
function listBootedEmulatorSerials(sdk) {
  const booted = [];
  for (const serial of listDeviceSerials(sdk).filter((s) => s.startsWith('emulator-'))) {
    try {
      const { stdout } = adb(sdk, ['shell', 'getprop', 'sys.boot_completed'], serial);
      if (stdout.trim() === '1') booted.push(serial);
    } catch {
      // not ready / gone — not a candidate
    }
  }
  return booted;
}

/**
 * What to do about reuse — a pure decision given what is already running and whatever the
 * caller asked for explicitly. One of:
 *   `{ mode: 'boot' }`                     — nothing to reuse, or MAESTRO_AVD opted out
 *   `{ mode: 'reuse', serial }`            — exactly one usable candidate
 *   `{ mode: 'ambiguous', serials }`       — more than one booted emulator, no explicit pick
 *   `{ mode: 'serial-not-found', serial }` — MAESTRO_SERIAL named one that isn't booted
 *
 * `explicitAvdRequested` (MAESTRO_AVD set) opts out of reuse entirely, the same way it already
 * opts `ensureAvd()` out of its own "fall back to whatever AVD exists" behaviour: naming an AVD
 * is a request for *that* AVD, not "whatever happens to be running" — checked first, so it also
 * takes priority over an explicit MAESTRO_SERIAL (contradictory input; MAESTRO_AVD wins since
 * `ensureAvd()` is what will actually act on it). `explicitSerial` (MAESTRO_SERIAL) is the
 * disambiguator for the case this exists for: a developer with more than one emulator open.
 * With neither set, more than one booted emulator is `ambiguous` rather than silently guessing
 * — guessing wrong means installing/clearing app data on, and later maybe shutting down, an
 * emulator the developer didn't mean to touch.
 */
function decideEmulatorReuse({ bootedSerials, explicitAvdRequested, explicitSerial }) {
  if (explicitAvdRequested) return { mode: 'boot' };
  if (explicitSerial) {
    return bootedSerials.includes(explicitSerial)
      ? { mode: 'reuse', serial: explicitSerial }
      : { mode: 'serial-not-found', serial: explicitSerial };
  }
  if (bootedSerials.length === 0) return { mode: 'boot' };
  if (bootedSerials.length === 1) return { mode: 'reuse', serial: bootedSerials[0] };
  return { mode: 'ambiguous', serials: bootedSerials };
}

/** The ABI a live device is actually running, read from the device itself — no AVD config file
 * to consult when the AVD that produced it isn't ours to know about. */
function abiFromRunningDevice(sdk, serial) {
  try {
    const { status, stdout } = adb(sdk, ['shell', 'getprop', 'ro.product.cpu.abi'], serial);
    if (status !== 0) return null;
    const abi = stdout.trim();
    return KNOWN_ABIS.includes(abi) ? abi : null;
  } catch {
    return null;
  }
}

/**
 * The AVD name a running emulator reports, via the emulator console's `avd name` command
 * (routed through `adb emu`) — not a config file, since the point is finding out what a
 * *running* device is, which may not be anything this script created or knows the AVD
 * directory for. Used only to fail fast when an explicitly-requested MAESTRO_AVD is already
 * running: booting a second instance of the same AVD is refused by the emulator itself, and
 * without this check that refusal would otherwise only surface as a boot-timeout failure
 * `BOOT_TIMEOUT_MS` later with a much less actionable message.
 */
function avdNameOfRunningDevice(sdk, serial) {
  try {
    const { status, stdout } = adb(sdk, ['emu', 'avd', 'name'], serial);
    if (status !== 0) return null;
    // Typical output is the name on its own line, then "OK".
    const first = stdout.split('\n').map((l) => l.trim()).find(Boolean);
    return first && first !== 'OK' ? first : null;
  } catch {
    return null;
  }
}

/**
 * Fails fast if `MAESTRO_AVD` names an AVD that is already running as one of `bootedSerials` —
 * left unchecked, this would only surface once `BOOT_TIMEOUT_MS` elapsed waiting on a second
 * instance the emulator itself refuses to start.
 *
 * Pulled out of `main()` (and `throw`ing itself, via `fail()`, rather than returning a verdict
 * for the caller to act on) specifically so this is directly testable as *behaviour*: a test
 * that only pattern-matches the source text around the call site — "does the string `fail(`
 * still appear near this message?" — would not notice a change from `fail(...)` to `warn(...)`
 * here, since the message and the surrounding structure can read identically either way. Only
 * asserting that calling this actually throws closes that gap.
 */
function assertNoAvdNameCollision({ sdk, explicitAvdRequested, bootedSerials, avdName }) {
  if (!explicitAvdRequested) return;
  for (const s of bootedSerials) {
    if (avdNameOfRunningDevice(sdk, s) === avdName) {
      fail(
        `AVD "${avdName}" is already running as ${s}. Omit MAESTRO_AVD to reuse it ` +
          `(or set MAESTRO_SERIAL=${s} to be explicit), or stop it first.`
      );
    }
  }
}

// ─── Build, install, Metro ────────────────────────────────────────────────────

/**
 * Regenerate android/ when it is missing, or when the config that produced it has changed.
 *
 * Previously this ran only when android/ was absent, so an app.json or dependency change
 * left a stale native project in place and the suite tested a build that no longer matched
 * the source. The fingerprint covers app.json (scheme, permissions, plugins — all of which
 * prebuild bakes into the manifest) and package.json (native modules arrive as dependencies).
 * A changed fingerprint forces `--clean`, because prebuild merges into an existing tree and
 * a removed plugin would otherwise survive in the generated manifest.
 */
function appConfigFingerprint() {
  const crypto = require('node:crypto');
  const parts = [];
  for (const file of ['app.json', 'package.json']) {
    try {
      parts.push(fs.readFileSync(path.join(ROOT, file), 'utf8'));
    } catch {
      parts.push('');
    }
  }
  return crypto.createHash('sha256').update(parts.join('\0')).digest('hex');
}

function ensureNativeProject() {
  const fingerprint = appConfigFingerprint();
  const havePrebuild = fs.existsSync(ANDROID_DIR);
  let stale = false;
  if (havePrebuild) {
    let stamped = null;
    try {
      stamped = fs.readFileSync(PREBUILD_STAMP, 'utf8').trim();
    } catch {
      stamped = null; // generated before stamping existed — treat as unknown, not stale
    }
    stale = stamped !== null && stamped !== fingerprint;
  }

  if (havePrebuild && !stale) return;
  log(
    havePrebuild
      ? 'app.json/package.json changed since android/ was generated — re-running expo prebuild --clean…'
      : 'android/ not present — running expo prebuild…'
  );
  const args = ['prebuild', '--platform', 'android', '--no-install'];
  if (stale) args.push('--clean');
  const pre = runSync(path.join(ROOT, 'node_modules', '.bin', 'expo'), args);
  if (pre.status !== 0) fail('expo prebuild failed (see output above).');
  fs.writeFileSync(PREBUILD_STAMP, fingerprint);
}

function gradleEnv(sdk, java) {
  const env = { ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk };
  // Only point JAVA_HOME at a concrete path; if `java` came from PATH, leave JAVA_HOME alone
  // and let Gradle find the same JDK on PATH.
  if (path.isAbsolute(java)) env.JAVA_HOME = path.dirname(path.dirname(java));
  return env;
}

/**
 * Compile the debug APK. Deliberately `assembleDebug` and NOT `installDebug`: assembling
 * needs no device, so the caller can start it before the emulator has booted and let the two
 * overlap. `installDebug` would drag the whole build in behind the boot for no reason — the
 * emulator used to sit idle for the entire Gradle run, competing for CPU and RAM with it.
 */
async function assembleDebug(sdk, java, abi) {
  ensureNativeProject();

  const gradlew = path.join(ANDROID_DIR, 'gradlew');
  if (!fs.existsSync(gradlew)) {
    fail('android/gradlew missing after prebuild — cannot build the debug APK.');
  }

  // The 10–40 minute figure is a *first-build* cost (toolchain download + compiling every
  // native module for each ABI). Once ~/.gradle is populated the same step is seconds, and
  // printing the scary number every time trains people to ignore it.
  const gradleCachePrimed = fs.existsSync(path.join(os.homedir(), '.gradle', 'caches'));
  log(
    gradleCachePrimed
      ? `building debug APK${canOverlapBuildAndBoot() ? ' (in parallel with the emulator boot)' : ''}…`
      : 'building debug APK (first Gradle run downloads the Android toolchain; this can take ' +
          '10–40 minutes — later runs are seconds)…'
  );
  // `await` is load-bearing: runStreaming returns a Promise, so reading `.code` off the
  // unresolved Promise made every run abort with "exit undefined" while Gradle kept going.
  const gradleArgs = [':app:assembleDebug', '-x', 'lint'];
  // A Gradle daemon is worth keeping on a developer machine — it is why a warm build here is
  // seconds — and worthless on CI, where the VM is discarded straight afterwards. Deliberately
  // NOT `gradlew --stop` in teardown: that kills every daemon for this Gradle version,
  // including the ones the developer's IDE is using. Gradle reuses one idle daemon across
  // runs rather than stacking them (verified with `gradlew --status`); the memory pressure
  // seen during this ticket came from two daemons for two different JDKs, not from a leak.
  if (process.env.CI) gradleArgs.push('--no-daemon');
  if (abi) {
    gradleArgs.push(`-PreactNativeArchitectures=${abi}`);
    log(`building for ${abi} only — the ABI this AVD runs`);
  } else {
    warn('building every architecture, which is much slower — see the ABI warning above');
  }
  const res = await runStreaming(gradlew, gradleArgs, {
    cwd: ANDROID_DIR,
    env: gradleEnv(sdk, java),
    timeoutMs: GRADLE_TIMEOUT_MS,
  });
  if (res.code !== 0) {
    fail(`Gradle :app:assembleDebug failed (exit ${res.code}).`, res.code || 1);
  }
  if (!fs.existsSync(DEBUG_APK)) {
    fail(`Gradle reported success but ${DEBUG_APK} is missing.`);
  }
  exportBuiltApk();
}

/**
 * Reusing a debug APK across runs (MAESTRO_APK / MAESTRO_APK_OUT).
 *
 * A debug build does not embed the JS bundle; the app loads it from Metro at launch (see
 * startMetro). So the APK depends only on the native inputs: autolinked native modules,
 * config plugins and app.json. CI keys a cache on `@expo/fingerprint` over exactly those
 * (.github/workflows/test-native-e2e.yml). A PR that only changes JS, which is nearly every
 * PR that triggers this suite, then installs the cached APK instead of spending ~9 minutes
 * in Gradle. The cache key, not this runner, decides whether a cached APK is still valid.
 *
 * Exported only from here, after Gradle and the existence check both succeeded, so a failed
 * or partial build can never reach the cache.
 */
function exportBuiltApk() {
  const out = process.env.MAESTRO_APK_OUT;
  if (!out) return;
  const dest = path.resolve(out);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(DEBUG_APK, dest);
  log(`copied the debug APK to ${dest} (MAESTRO_APK_OUT)`);
}

/**
 * The prebuilt APK named by MAESTRO_APK, checked before anything boots. The file must exist
 * and carry native libraries for the AVD's ABI: an APK built for another ABI installs fine
 * and then crashes on launch, which reads as a flow failure rather than a wrong artifact.
 * Zip entry names are stored uncompressed, so a byte search for `lib/<abi>/` is enough
 * without unpacking anything.
 */
function resolvePrebuiltApk(abi) {
  const raw = process.env.MAESTRO_APK;
  if (!raw) return null;
  const apk = path.resolve(raw);
  if (!fs.existsSync(apk)) {
    fail(`MAESTRO_APK=${raw} does not exist. Unset it to build the debug APK instead.`);
  }
  if (abi && !apkHasAbi(apk, abi)) {
    fail(
      `MAESTRO_APK=${raw} has no native libraries for ${abi}, the ABI of the AVD this run ` +
        'boots, so it was built for another ABI. Unset MAESTRO_APK to rebuild.'
    );
  }
  return apk;
}

function apkHasAbi(apk, abi) {
  return fs.readFileSync(apk).includes(Buffer.from(`lib/${abi}/`));
}

/**
 * Install the assembled APK onto the emulator this run started.
 *
 * `adb install` can print "Failure [...]" while still exiting 0, so the output is checked as
 * well as the status — a silently failed install would surface much later as a flow timing
 * out on a screen belonging to the previous build.
 */
/**
 * Signature-mismatch install failures Android reports when a differently-signed build of the
 * same app is already on the device. The case this exists for: reusing a developer's own
 * emulator (TICKET — Apple Silicon) means it may already carry an EAS `preview`/production
 * build, which is NOT signed with the debug keystore this script's APK is.
 */
const SIGNATURE_MISMATCH_INSTALL_FAILURE = /INSTALL_FAILED_UPDATE_INCOMPATIBLE|signatures do not match/i;

function installDebugApk(sdk, serial, apk = DEBUG_APK) {
  log(`installing debug APK ${apk}…`);
  const res = adb(sdk, ['install', '-r', '-d', apk], serial);
  const output = `${res.stdout || ''}${res.stderr || ''}`;
  if (res.status === 0 && !/Failure|Error:/i.test(output)) return;

  if (SIGNATURE_MISMATCH_INSTALL_FAILURE.test(output)) {
    // Never uninstalled automatically: whatever is on there (an EAS preview build, say) may be
    // something the developer still wants, and this script has no way to tell the difference
    // between "stale test leftover" and "the build I'm actually using right now".
    fail(
      `Could not install the debug build on ${serial}: it already has a BreadSheet install ` +
        `signed with a different certificate (most likely an EAS preview/production build — ` +
        'those use a different keystore from this debug build). This script never uninstalls ' +
        `anything automatically — remove it yourself first: \`adb -s ${serial} uninstall ${APP_ID}\`, ` +
        `then re-run. (${output.trim()})`
    );
  }
  fail(`adb install of the debug APK failed. ${output.trim()}`);
}

function startMetro() {
  log(`starting Metro on :${METRO_PORT}…`);
  const logFd = openLogFd('metro.log');
  const child = spawn(
    path.join(ROOT, 'node_modules', '.bin', 'expo'),
    ['start', '--port', METRO_PORT],
    { detached: true, stdio: ['ignore', logFd, logFd] }
  );
  child.unref();
  return child;
}

async function waitForMetro() {
  const deadline = Date.now() + METRO_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const body = await httpGet(METRO_STATUS_URL);
    if (body && body.includes('packager-status:running')) {
      log('Metro is serving');
      return;
    }
    await sleep(3000);
  }
  fail(
    `Metro did not come up on :${METRO_PORT} within ${METRO_TIMEOUT_MS / 1000}s ` +
      '(see e2e/maestro/artifacts/metro.log).'
  );
}

// ─── QA output capture ─────────────────────────────────────────────────────────
//
// Every run — pass or fail — leaves a readable record under qa-output/<timestamp>/ at the
// repo root, so results can be inspected from the project folder without hunting through
// ~/.maestro or this package's gitignored e2e/maestro/artifacts/. qa-output/ is itself
// gitignored (root .gitignore): it is a local run record, not something to commit.

const QA_OUTPUT_ROOT = path.join(REPO_ROOT, 'qa-output');
/** `maestro test --format junit --output <this>` — read back afterwards for per-flow results. */
const JUNIT_REPORT_PATH = path.join(ARTIFACTS_DIR, 'maestro-report.xml');

/** A filesystem-safe timestamp for a qa-output run directory, sortable lexically by time. */
function timestampSlug(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-');
}

/**
 * Per-flow pass/fail out of Maestro's own JUnit report — not re-derived from stdout, which
 * this runner only streams through to the console rather than captures. Hand-rolled instead of
 * pulling in an XML parser for one small, fixed shape: each `<testcase name="...">` is a flow,
 * and it failed iff it contains a `<failure` (or `<error`) child element.
 */
function parseJUnitFlowResults(xml) {
  const results = [];
  // Captures the opening tag's attributes separately from the body, so a `status="skipped"`
  // attribute (one shape JUnit emitters use) and a `<skipped>`/`<failure>`/`<error>` child
  // element (the other shape) are both checked — a prior version only checked for a
  // `<failure`/`<error` child, so a skipped flow (no failure, no error, just never run) read
  // as a pass.
  const testcaseRe = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;
  let match;
  while ((match = testcaseRe.exec(xml || '')) !== null) {
    const [, attrs, body] = match;
    const nameMatch = /\bname="([^"]*)"/.exec(attrs);
    const statusMatch = /\bstatus="([^"]*)"/.exec(attrs);
    const status = statusMatch ? statusMatch[1].toLowerCase() : null;
    const passed = status
      ? /^(passed|pass|success)$/.test(status)
      : !(body && /<(failure|error|skipped)\b/.test(body));
    results.push({ name: nameMatch ? nameMatch[1] : '', passed });
  }
  return results;
}

/**
 * Copies whatever this run produced into qa-output/<timestamp>/ and writes summary.json.
 * Deliberately tolerant of partial runs — called from `main`'s `finally`, so it must never
 * throw over a missing file (a prerequisite failure before Maestro ever started leaves nothing
 * to collect) and must never mask the real exit code by failing itself.
 *
 * Only non-secret identifiers go into summary.json: versions, platform/arch, the API level and
 * ABI the flows ran against, and per-flow pass/fail — never an env var's value (EXPO_PUBLIC_*
 * included), a token, or a full command line.
 */
function collectQaOutput({
  timestamp,
  maestroPath,
  javaPath,
  serial,
  apiLevel = null,
  avdLabel,
  targetAbi,
  exitCode,
  reusedExistingEmulator,
  ranFlows,
  maestroRunNotBefore = null,
  // Injected so tests never touch the real home directory or the real repo's qa-output/ —
  // production call sites rely on the defaults.
  maestroTestsRoot = path.join(os.homedir(), '.maestro', 'tests'),
  outputRoot = QA_OUTPUT_ROOT,
  artifactsDir = ARTIFACTS_DIR,
  junitReportPath = JUNIT_REPORT_PATH,
}) {
  try {
    const dir = path.join(outputRoot, timestamp);
    fs.mkdirSync(dir, { recursive: true });

    // Our own emulator/Metro logs. Raw tool output, copied verbatim — unlike summary.json
    // below, these are NOT scrubbed, so they are not the guaranteed-secret-free part of this
    // directory (see README.md / frontend.md).
    const logsDir = path.join(dir, 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    for (const name of ['emulator.log', 'metro.log']) {
      const src = path.join(artifactsDir, name);
      if (fs.existsSync(src)) fs.copyFileSync(src, path.join(logsDir, name));
    }

    // Maestro's own JUnit report, if the run got far enough to produce one. The caller deletes
    // any pre-existing report before invoking Maestro, so finding one here means THIS run wrote
    // it — never a stale report left over from a previous invocation.
    let junitXml = null;
    if (fs.existsSync(junitReportPath)) {
      junitXml = fs.readFileSync(junitReportPath, 'utf8');
      fs.copyFileSync(junitReportPath, path.join(dir, 'maestro-report.xml'));
    }

    // Maestro's own per-step screenshots + view hierarchies, from its own run directory
    // (~/.maestro/tests/<its-own-timestamp>/). Guarded two ways against crediting a STALE
    // directory to this run: `ranFlows` (Maestro was never even invoked this run) and
    // `maestroRunNotBefore` (a timestamp captured right before invoking it — only a directory
    // Maestro itself created at or after that moment is eligible, so a run that crashed before
    // Maestro wrote anything new copies nothing rather than a previous run's screenshots).
    if (ranFlows && maestroRunNotBefore != null) {
      try {
        const runs = fs
          .readdirSync(maestroTestsRoot)
          .map((name) => ({ name, mtime: fs.statSync(path.join(maestroTestsRoot, name)).mtimeMs }))
          .filter((r) => r.mtime >= maestroRunNotBefore)
          .sort((a, b) => b.mtime - a.mtime);
        if (runs.length > 0) {
          fs.cpSync(path.join(maestroTestsRoot, runs[0].name), path.join(dir, 'screenshots'), {
            recursive: true,
          });
        }
      } catch {
        // No Maestro run directory yet — nothing ran far enough to produce screenshots.
      }
    }

    const versions = {
      node: process.version,
      maestro: maestroPath ? safeVersionOf(maestroPath) : null,
      java: javaPath ? safeVersionOf(javaPath, '-version') : null,
    };

    // Exactly these keys, and no others: this is the one guaranteed-secret-free file in
    // qa-output/, so a future change that spreads `process.env` or a raw command line into it
    // must be an explicit, reviewed decision — not something that slips in unnoticed the way
    // an added `env: process.env` field would.
    const summary = {
      timestamp,
      platform: os.platform(),
      arch: os.arch(),
      versions,
      emulator: { avd: avdLabel, serial, abi: targetAbi, apiLevel, reusedExistingEmulator },
      ranFlows,
      exitCode,
      flows: junitXml ? parseJUnitFlowResults(junitXml) : null,
    };
    fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify(summary, null, 2));
    log(`qa output written to ${dir}`);
  } catch (err) {
    warn(`could not write qa-output/ (non-fatal): ${err.message}`);
  }
}

/** First line of `<bin> --version` (or `-version`, for `java`), or null if it can't be run. */
function safeVersionOf(bin, flag = '--version') {
  try {
    const res = runSync(bin, [flag]);
    return (`${res.stdout}\n${res.stderr}`.trim().split('\n')[0] || null);
  } catch {
    return null;
  }
}

/**
 * `ro.build.version.sdk` off the live device. Deliberately called BEFORE `teardown()`: an
 * emulator this script started is killed there, and a property read against a serial that no
 * longer exists comes back empty — so a successful run's own summary.json would otherwise
 * report its own API level as unknown.
 */
function probeApiLevel(sdk, serial) {
  if (!serial || !sdk) return null;
  try {
    const { status, stdout } = adb(sdk, ['shell', 'getprop', 'ro.build.version.sdk'], serial);
    return status === 0 ? stdout.trim() || null : null;
  } catch {
    return null;
  }
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
  resetArtifactLogs();
  if (!fs.existsSync(FLOWS_DIR) || !fs.readdirSync(FLOWS_DIR).some((f) => f.endsWith('.yaml'))) {
    fail(`no Maestro flows found under ${FLOWS_DIR}`);
  }

  // Every prerequisite is resolved BEFORE anything slow or stateful starts —
  // including Maestro itself, which used to be looked up after the Gradle build
  // and so reported "not installed" 10–40 minutes into a run.
  ensureAppCredentials();
  const sdk = resolveAndroidSdk();
  const java = resolveJava();
  log(`Android SDK: ${sdk}`);
  log(`Java: ${java}`);
  const maestro = resolveMaestro();
  log(`Maestro: ${maestro}`);

  // Prefer whatever emulator is already running (e.g. started by hand from Android Studio,
  // the normal way to have one open on a Mac) over booting/creating our own — see the section
  // comment above listBootedEmulatorSerials(). An explicit MAESTRO_AVD opts out of reuse, same
  // as it already opts ensureAvd() out of falling back to "whatever exists"; MAESTRO_SERIAL
  // disambiguates when more than one emulator is already running (silently picking one would
  // mean installing/clearing app data on, and maybe later shutting down, the wrong device).
  const explicitAvdRequested = Boolean(process.env.MAESTRO_AVD);
  const explicitSerial = process.env.MAESTRO_SERIAL || null;
  const bootedSerials = listBootedEmulatorSerials(sdk);
  const reuseDecision = decideEmulatorReuse({ bootedSerials, explicitAvdRequested, explicitSerial });

  if (reuseDecision.mode === 'ambiguous') {
    fail(
      `More than one emulator is already running (${reuseDecision.serials.join(', ')}) — set ` +
        'MAESTRO_SERIAL=<one of these> to pick one, or stop the others first. Guessing which ' +
        'one to install onto and clear app data on is not a decision this script will make for you.'
    );
  }
  if (reuseDecision.mode === 'serial-not-found') {
    fail(
      `MAESTRO_SERIAL=${reuseDecision.serial} is not an already-booted emulator. Booted: ` +
        `${bootedSerials.length ? bootedSerials.join(', ') : '(none)'}.`
    );
  }

  assertNoAvdNameCollision({ sdk, explicitAvdRequested, bootedSerials, avdName: AVD_NAME });

  const reuseSerial = reuseDecision.mode === 'reuse' ? reuseDecision.serial : null;

  let avd = null;
  let avdLabel;
  let targetAbi;
  if (reuseSerial) {
    avdLabel = `reused:${reuseSerial}`;
    targetAbi = abiFromRunningDevice(sdk, reuseSerial);
    log(`emulator: reusing already-running ${reuseSerial} — this run will not shut it down`);
  } else {
    avd = ensureAvd(sdk, path.isAbsolute(java) ? path.dirname(path.dirname(java)) : undefined);
    avdLabel = avd;
    log(`AVD: ${avd}`);
    // Read before anything boots: the APK must match the device it will be installed on.
    targetAbi = avdAbi(avd);
  }
  const prebuiltApk = resolvePrebuiltApk(targetAbi);
  if (prebuiltApk) log(`prebuilt APK: ${prebuiltApk} (MAESTRO_APK), skipping prebuild and Gradle`);

  // Lets a machine verify that it *can* run the suite (SDK, JDK, Maestro, AVD/an already-running
  // emulator all resolved) in a second, instead of finding out 40 minutes into a Gradle
  // build. The prerequisite phase is the part that varies per machine.
  if (process.env.MAESTRO_PREREQS_ONLY === '1') {
    log('MAESTRO_PREREQS_ONLY=1 — prerequisites OK, not booting the emulator');
    process.exit(0);
  }

  const preexistingSerials = listDeviceSerials(sdk);
  let emulatorChild = null;
  let metroChild = null;
  let serial = reuseSerial;
  let exitCode = 1;
  let startedEmulator = false;
  let ranFlows = false;
  let flowsStartedAt = null;
  let apiLevel = null;
  const runTimestamp = timestampSlug();

  // Runs teardown + qa-output capture exactly once, however the run ends — normal completion
  // below, or a signal. `didFinish` makes the two paths mutually exclusive: a signal that
  // arrives while the normal `finally` is already running teardown must not run it a second
  // time (double `adb emu kill`/SIGTERM is harmless, but a double qa-output write is not —
  // it would stomp the same timestamp directory mid-write).
  let didFinish = false;
  function finishOnce() {
    if (didFinish) return;
    didFinish = true;
    // Probe BEFORE teardown: an emulator this script started no longer answers once
    // `adb emu kill` has run, so apiLevel would otherwise read as unknown on every successful
    // own-boot run — it's only still readable because we grab it first.
    apiLevel = probeApiLevel(sdk, serial);
    teardown(sdk, serial, metroChild, emulatorChild, { startedEmulator });
    collectQaOutput({
      timestamp: runTimestamp,
      maestroPath: maestro,
      javaPath: java,
      serial,
      apiLevel,
      avdLabel,
      targetAbi,
      exitCode,
      reusedExistingEmulator: Boolean(reuseSerial),
      ranFlows,
      maestroRunNotBefore: flowsStartedAt,
    });
  }
  function onSignal(signal, code) {
    return () => {
      log(`received ${signal} — tearing down and recording qa-output before exiting ${code}`);
      exitCode = code;
      finishOnce();
      process.exit(code);
    };
  }
  process.on('SIGINT', onSignal('SIGINT', 130));
  process.on('SIGTERM', onSignal('SIGTERM', 143));

  try {
    if (reuseSerial) {
      // Nothing to boot — just build (unless a prebuilt APK was supplied).
      if (!prebuiltApk) await assembleDebug(sdk, java, targetAbi);
    } else if (prebuiltApk) {
      emulatorChild = bootEmulator(sdk, avd);
      serial = await waitForBoot(sdk, preexistingSerials);
      startedEmulator = true;
    } else if (canOverlapBuildAndBoot()) {
      // Overlapping the Gradle build with the emulator boot is a win on a developer machine and
      // a liability on a small CI runner: a cold RN build saturates every core, the emulator
      // gets starved, and it fails to attach to adb inside BOOT_TIMEOUT_MS while Gradle is still
      // compiling. Observed on a 2-vCPU GitHub runner — "emulator did not attach to adb within
      // 300s" with Kotlin tasks still printing after teardown. So overlap only where there are
      // cores to spare, and otherwise build first and boot into an idle machine.
      emulatorChild = bootEmulator(sdk, avd);
      const assembling = assembleDebug(sdk, java, targetAbi);
      serial = await waitForBoot(sdk, preexistingSerials);
      await assembling;
      startedEmulator = true;
    } else {
      log(`${cpuCount()} usable CPU(s) — building first, then booting (no overlap)`);
      await assembleDebug(sdk, java, targetAbi);
      emulatorChild = bootEmulator(sdk, avd);
      serial = await waitForBoot(sdk, preexistingSerials);
      startedEmulator = true;
    }

    adb(sdk, ['reverse', `tcp:${METRO_PORT}`, `tcp:${METRO_PORT}`], serial);

    // Build + install FIRST: `pm clear` / `pm grant` both need the package to
    // exist. Run before the install and they fail silently on a fresh device
    // (no CAMERA pre-grant) and never wipe anything on a repeat run — leaving
    // the previous run's guest session behind, which lands the app in the tabs
    // and stalls both flows on "Continue as Guest". The only device state this script ever
    // touches, reused emulator or not, is BreadSheet's own app data — nothing device-wide.
    installDebugApk(sdk, serial, prebuiltApk || DEBUG_APK);

    // Fresh app data (wipes any leftover session from a previous run)…
    const cleared = adb(sdk, ['shell', 'pm', 'clear', APP_ID], serial);
    if (cleared.status !== 0) {
      fail(
        `adb pm clear ${APP_ID} failed after install — the flows need a signed-out ` +
          `app to start from. ${cleared.stderr || cleared.stdout}`
      );
    }
    // …then pre-grant the camera permission so the flow never races a system
    // dialog (the flow also taps "While using the app" defensively). `pm clear`
    // revokes runtime permissions, so this must follow it.
    const granted = adb(
      sdk, ['shell', 'pm', 'grant', APP_ID, 'android.permission.CAMERA'], serial
    );
    if (granted.status !== 0) {
      warn(
        `could not pre-grant CAMERA (${granted.stderr || granted.stdout}) — the flow ` +
          'falls back to tapping the runtime permission dialog.'
      );
    }

    metroChild = startMetro();
    await waitForMetro();

    const flowTarget = process.env.MAESTRO_FLOW
      ? path.join(FLOWS_DIR, process.env.MAESTRO_FLOW)
      : FLOWS_DIR;
    log(`running Maestro flows: ${flowTarget}`);
    // Deleted, not merely overwritten-on-success: a crashed run (Maestro killed, hung past its
    // own timeout, or this process signalled) must never leave a PASSING report from a
    // previous invocation sitting there for collectQaOutput to pick up and misreport as this
    // run's result.
    try {
      fs.rmSync(JUNIT_REPORT_PATH, { force: true });
    } catch {
      // nothing to remove
    }
    flowsStartedAt = Date.now();
    ranFlows = true;
    const res = await runStreaming(
      maestro,
      ['test', flowTarget, '--format', 'junit', '--output', JUNIT_REPORT_PATH],
      { env: serial ? { ANDROID_SERIAL: serial } : {} }
    );
    exitCode = res.code === 0 ? 0 : 1;
  } catch (err) {
    // `exitCode` feeds straight into collectQaOutput() below, in `finally` — it has to already
    // match whatever the outer `main().catch()` is about to pass to `process.exit()`, or
    // summary.json's `exitCode` silently lies about how the process actually exited (it used to
    // stay at the function's initial default, 1, even for a RunnerError's own `code`, e.g. 2).
    exitCode = err instanceof RunnerError ? err.code : 1;
    throw err;
  } finally {
    finishOnce();
  }

  if (exitCode === 0) {
    log('✅ all Maestro flows passed');
  } else {
    console.error(
      '[test:maestro] ❌ Maestro flows failed — see output above, e2e/maestro/artifacts/ for\n' +
        '  emulator/Metro logs, and ~/.maestro/tests/<newest>/ for per-step screenshots and\n' +
        '  view hierarchies (the hierarchy JSON is what tells you a view was off-screen\n' +
        '  rather than mis-identified).'
    );
  }
  log(`qa-output: qa-output/${runTimestamp}/ (repo root)`);
  process.exit(exitCode);
}

/**
 * `startedEmulator` gates the `adb emu kill` call, not the serial's presence: a reused
 * emulator (started by the user from Android Studio, not this script) must never be shut down
 * here, no matter whether the run passed, failed, or died mid-flow.
 */
function teardown(sdk, serial, metroChild, emulatorChild, { startedEmulator = true } = {}) {
  log('tearing down…');
  if (startedEmulator) {
    try {
      adb(sdk, ['emu', 'kill'], serial);
    } catch {
      // emulator already gone
    }
  } else if (serial) {
    // The emulator itself is left exactly as the user had it — but the `adb reverse` port
    // forward this run added is ours to clean up, not theirs to inherit: left in place, it
    // would keep pointing :METRO_PORT on the device at a Metro process that is about to die.
    try {
      adb(sdk, ['reverse', '--remove', `tcp:${METRO_PORT}`], serial);
    } catch {
      // already gone, or was never set up (e.g. the run died before reaching it)
    }
    log(`leaving emulator ${serial} running — this run reused it rather than starting it`);
  }
  // Both children are `detached`, so they lead their own process groups: expo
  // spawns Metro as a child of itself, and killing only the wrapper leaves Metro
  // holding :8081 for the next run. Negative pid signals the whole group.
  for (const child of [metroChild, emulatorChild]) {
    if (!child || !child.pid) continue;
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      try {
        child.kill('SIGTERM');
      } catch {
        // already gone
      }
    }
  }
}

if (require.main === module) {
  main().catch((err) => {
    if (err instanceof RunnerError) {
      console.error(`[test:maestro] ERROR: ${err.message}`);
      process.exit(err.code);
    }
    console.error('[test:maestro] unexpected failure:', err);
    process.exit(1);
  });
} else {
  // Required (not executed) → expose the pure helpers so the units that carried
  // the defects — AVD discovery, JDK version parsing — are directly testable.
  // See scripts/test-maestro-wiring.test.js.
  module.exports = {
    RunnerError,
    REQUIRED_APP_ENV,
    adb,
    bootEmulator,
    assembleDebug,
    apkHasAbi,
    exportBuiltApk,
    resolvePrebuiltApk,
    canOverlapBuildAndBoot,
    cpuCount,
    ensureNativeProject,
    ensureAppCredentials,
    javaMajorVersion,
    listDeviceSerials,
    listExistingAvds,
    teardown,
    waitForBoot,
    MIN_JAVA_MAJOR,
    MAX_JAVA_MAJOR,
    avdAbi,
    ABI_SOURCES,
    KNOWN_ABIS,
    isUsableJavaMajor,
    installedSystemImages,
    systemJavaCandidates,
    // Apple Silicon / macOS support (TICKET — Maestro on Apple Silicon)
    abiForArch,
    defaultSystemImage,
    HOST_ABI,
    androidSdkCandidates,
    macJvmCandidates,
    homebrewPrefixes,
    homebrewJavaCandidates,
    parseJavaHomeDashV,
    javaHomeDashVCandidates,
    javaCandidateList,
    javaInstallHint,
    gpuModeForPlatform,
    listBootedEmulatorSerials,
    decideEmulatorReuse,
    abiFromRunningDevice,
    avdNameOfRunningDevice,
    assertNoAvdNameCollision,
    parseJUnitFlowResults,
    timestampSlug,
    collectQaOutput,
    probeApiLevel,
    resetArtifactLogs,
    installDebugApk,
    SIGNATURE_MISMATCH_INSTALL_FAILURE,
    REPO_ROOT,
    QA_OUTPUT_ROOT,
    JUNIT_REPORT_PATH,
    ARTIFACTS_DIR,
  };
}
