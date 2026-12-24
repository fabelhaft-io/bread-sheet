/**
 * TICKET-P9-003 — guards for the Maestro native E2E suite.
 *
 * Two jobs:
 *
 *  1. Wiring that must not rot: the reviewer's test matrix runs
 *     `npm --prefix bread-sheet-app run test:maestro` conditionally for
 *     camera/scan tickets, so the npm script, the runner and the flows have to
 *     keep matching each other.
 *  2. Regressions for the defects that made the runner unable to complete a run
 *     (missing `await`, adb calls before the install, AVD discovery through a
 *     tool that isn't installed). Those are unit-tested against the runner's own
 *     exported helpers where the logic is pure, and asserted structurally where
 *     the code needs a real device.
 *
 * No emulator and no Maestro CLI are required — the runner exercises those.
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const RUNNER_PATH = path.join(ROOT, 'scripts', 'test-maestro.js');
const RUNNER_SRC = fs.readFileSync(RUNNER_PATH, 'utf8');
// Requiring the runner must not execute it — it guards on `require.main`.
const runner = require('./test-maestro.js');

/** A throwaway SDK layout with an `emulator` binary that prints AVD names. */
function fakeSdkWithAvds(names) {
  const sdk = fs.mkdtempSync(path.join(os.tmpdir(), 'p9003-sdk-'));
  fs.mkdirSync(path.join(sdk, 'emulator'), { recursive: true });
  const bin = path.join(sdk, 'emulator', 'emulator');
  fs.writeFileSync(bin, `#!/bin/sh\n${names.map((n) => `echo "${n}"`).join('\n')}\n`);
  fs.chmodSync(bin, 0o755);
  return sdk;
}

/**
 * Index of a call site, skipping the function declaration of the same name — `indexOf` on a
 * bare name finds `function foo(` first, which sits above every call and quietly makes any
 * "X happens after Y" ordering assertion vacuous.
 */
function callSiteIndex(src, name) {
  const re = new RegExp(`^[^\\S\\n]+(?:await\\s+)?${name}\\(`, 'm');
  const match = re.exec(src);
  return match ? match.index : -1;
}

/**
 * Source with comments removed. A guard that greps raw source matches its own explanatory
 * comments — the `--stop` check below failed against a comment saying why --stop is wrong.
 */
function codeOnly(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

describe('Maestro E2E wiring (TICKET-P9-003)', () => {
  test('package.json exposes the test:maestro script the reviewer runs', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    expect(pkg.scripts['test:maestro']).toBe('node scripts/test-maestro.js');
  });

  test('runner script exists and parses as valid JavaScript', () => {
    expect(fs.existsSync(RUNNER_PATH)).toBe(true);
    // node --check compiles without executing — catches syntax errors that would
    // otherwise only surface when the reviewer runs the script.
    expect(() =>
      execFileSync(process.execPath, ['--check', RUNNER_PATH], { stdio: 'pipe' })
    ).not.toThrow();
  });

  test('every Maestro flow targets the app and asserts it reached the product screen', () => {
    const dir = path.join(ROOT, 'e2e', 'maestro');
    const flows = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.yaml') || f.endsWith('.yml'))
      .sort();
    expect(flows.length).toBeGreaterThanOrEqual(1);

    for (const flow of flows) {
      const yaml = fs.readFileSync(path.join(dir, flow), 'utf8');
      expect(yaml).toContain('appId: com.breadsheetexpo.breadsheet');
      // Landing assertions must be on the product screen's testIDs. Asserting
      // the literal barcode instead is vacuous: it is also the manual sheet's
      // placeholder, so it stays on screen when navigation never happened.
      // Matched loosely on purpose: the set of product-screen states may grow (it gained
      // `error` after a CI run showed a failed lookup reading as a navigation failure). What
      // must not change is that flows assert a product-screen testID rather than the barcode
      // text — "4006381333931" is also the manual sheet's placeholder, so a text assertion
      // stays satisfied when navigation never happened.
      expect(yaml).toMatch(/id: "\.\*product-\((?:screen\|not-found\|offline[^"]*)\)\.\*"/);
      expect(yaml).not.toMatch(/visible: ["']4006381333931["']/);
      expect(yaml).not.toMatch(/visible:\s*"4006381333931"/);
      // Every flow starts from a signed-out app: they run in sequence and each
      // signs in as a guest, so a flow that inherits the previous one's session
      // never sees "Continue as Guest".
      expect(yaml).toMatch(/launchApp:\s*\n\s*clearState: true/);
    }

    // The camera flow must actually drive a scan (the dev-only inject deep link).
    const scan = fs.readFileSync(path.join(dir, 'barcode-scan.yaml'), 'utf8');
    expect(scan).toContain('openLink');
    expect(scan).toContain('breadsheet://scan?inject=');
  });
});

describe('runner regressions (TICKET-P9-003)', () => {
  test('AVD discovery finds AVDs without cmdline-tools installed', () => {
    // The maintainer's machine: an SDK with an emulator and an AVD, but no
    // cmdline-tools — so no avdmanager. Discovering AVDs through avdmanager made
    // the runner refuse an AVD that exists, in exactly the case the fallback was
    // written for.
    const sdk = fakeSdkWithAvds(['Medium-Phone-Android-17', 'breadsheet-e2e']);
    expect(fs.existsSync(path.join(sdk, 'cmdline-tools'))).toBe(false);

    expect(runner.listExistingAvds(sdk)).toEqual(
      expect.arrayContaining(['Medium-Phone-Android-17', 'breadsheet-e2e'])
    );
  });

  test('AVD discovery also reads ANDROID_AVD_HOME when the emulator cannot run', () => {
    const avdHome = fs.mkdtempSync(path.join(os.tmpdir(), 'p9003-avd-'));
    fs.writeFileSync(path.join(avdHome, 'From-Disk.ini'), 'path=/nowhere\n');
    const previous = process.env.ANDROID_AVD_HOME;
    process.env.ANDROID_AVD_HOME = avdHome;
    try {
      // An SDK whose emulator binary does not exist at all.
      expect(runner.listExistingAvds(path.join(avdHome, 'no-such-sdk'))).toEqual(['From-Disk']);
    } finally {
      if (previous === undefined) delete process.env.ANDROID_AVD_HOME;
      else process.env.ANDROID_AVD_HOME = previous;
    }
  });

  test('adb device listing skips the header and reports serials', () => {
    const sdk = fs.mkdtempSync(path.join(os.tmpdir(), 'p9003-adb-'));
    fs.mkdirSync(path.join(sdk, 'platform-tools'), { recursive: true });
    const bin = path.join(sdk, 'platform-tools', 'adb');
    fs.writeFileSync(
      bin,
      '#!/bin/sh\nprintf "List of devices attached\\nemulator-5554\\tdevice\\nemulator-5556\\toffline\\n\\n"\n'
    );
    fs.chmodSync(bin, 0o755);

    expect(runner.listDeviceSerials(sdk)).toEqual(['emulator-5554', 'emulator-5556']);
  });

  test('the Gradle build step is awaited', () => {
    // `runStreaming` returns a Promise. Reading `.code` off it without awaiting
    // makes `res.code !== 0` true on every run, so the runner aborted with
    // "exit undefined" while the Gradle child kept going orphaned.
    // Asserted on the source, not on `fn.constructor.name`: babel-jest
    // transpiles async functions away when this module is required.
    expect(RUNNER_SRC).toMatch(/async function assembleDebug\(/);
    // The build is kicked off before the boot wait and awaited after it, so the two overlap.
    // Both halves matter: starting it without awaiting would install a half-built APK.
    expect(RUNNER_SRC).toMatch(/const assembling = assembleDebug\(/);
    expect(RUNNER_SRC).toMatch(/await assembling;/);
    const unawaited = RUNNER_SRC.split('\n').filter(
      (line) => /(?:^|[^.\w])runStreaming\(/.test(line) && !/await runStreaming\(/.test(line)
        && !/^\s*(?:\*|\/\/)/.test(line) && !/function runStreaming/.test(line)
    );
    expect(unawaited).toEqual([]);
  });

  test('app data is wiped and CAMERA granted only after the APK is installed', () => {
    // Before the install the package does not exist, so `pm clear` / `pm grant`
    // fail: no camera pre-grant on a first run, and no wipe on later runs — the
    // previous run's guest session then survives and both flows stall on
    // "Continue as Guest". Verified against a booted emulator: `pm clear` on a
    // package that is not installed exits 1 with "Failed".
    const install = callSiteIndex(RUNNER_SRC, 'installDebugApk');
    const clear = RUNNER_SRC.indexOf("'pm', 'clear'");
    const grant = RUNNER_SRC.indexOf("'pm', 'grant'");
    expect(install).toBeGreaterThan(-1);
    expect(clear).toBeGreaterThan(install);
    // `pm clear` revokes runtime permissions, so the grant has to follow it too.
    expect(grant).toBeGreaterThan(clear);
  });

  test('child processes are spawned onto a real file descriptor', () => {
    // `fs.createWriteStream` opens asynchronously, so its `fd` is still null on
    // the next line and `spawn` throws ERR_INVALID_ARG_VALUE for the stdio
    // argument — the runner died the moment it tried to boot the emulator.
    expect(RUNNER_SRC).not.toMatch(/createWriteStream\(/);
    expect(RUNNER_SRC).toMatch(/fs\.openSync\(path\.join\(ARTIFACTS_DIR/);
  });

  test('JDK probing rejects a JDK older than the Gradle build needs', () => {
    expect(runner.javaMajorVersion('openjdk version "21.0.3" 2024-04-16')).toBe(21);
    expect(runner.javaMajorVersion('openjdk version "17" 2021-09-14')).toBe(17);
    expect(runner.javaMajorVersion('java version "1.8.0_401"')).toBe(8);
    expect(runner.javaMajorVersion('no version here')).toBeNull();
    expect(runner.MIN_JAVA_MAJOR).toBe(17);
  });

  test('a failed step throws so the emulator and Metro still get torn down', () => {
    // `process.exit` does not unwind `finally`; every post-boot failure used to
    // orphan a headless emulator and a Metro server holding :8081. `finishOnce()` is what the
    // `finally` block calls now (it also has to run from a SIGINT/SIGTERM handler, not just
    // here), so the chain to assert is: finally -> finishOnce -> teardown.
    expect(RUNNER_SRC).toMatch(/function fail\([^)]*\)\s*\{\s*throw new RunnerError/);
    expect(RUNNER_SRC).toMatch(/\}\s*finally\s*\{\s*\n\s*finishOnce\(\);?\s*\n\s*\}/);
    const code = codeOnly(RUNNER_SRC);
    const finishOnceBody = code.slice(code.indexOf('function finishOnce('), code.indexOf('function onSignal('));
    expect(finishOnceBody).toMatch(/teardown\(/);
  });

  test('summary.json exitCode matches the real process exit code even on a RunnerError, not the function default', () => {
    // exitCode defaulted to 1 and was only ever overwritten by the Maestro-ran-and-finished
    // line below it — a RunnerError thrown earlier (fail()'s default `code` is 2) propagated
    // straight to finally/finishOnce() with exitCode still at 1, so summary.json recorded "1"
    // while `main().catch()` actually called `process.exit(err.code)` — 2. The catch clause
    // below is what makes the two agree before finishOnce() (and so collectQaOutput) runs.
    const code = codeOnly(RUNNER_SRC);
    const idx = code.indexOf('exitCode = res.code === 0 ? 0 : 1;');
    const after = code.slice(idx, idx + 400);
    expect(after).toMatch(/\}\s*catch \(err\) \{\s*\n\s*exitCode = err instanceof RunnerError \? err\.code : 1;\s*\n\s*throw err;\s*\n\s*\}\s*finally \{/);
  });

  // TICKET-P9-003 — credentials may come from the process environment, so a machine
  // running the agent dev team never has to park a credentials file in a worktree
  // agents can read. Half-set is an error, not a silent mix with the file.
  describe('Supabase credential resolution', () => {
    const KEYS = runner.REQUIRED_APP_ENV;
    let saved;

    beforeEach(() => {
      saved = KEYS.map((k) => process.env[k]);
      KEYS.forEach((k) => delete process.env[k]);
      delete process.env.MAESTRO_SKIP_ENV_CHECK;
    });

    afterEach(() => {
      KEYS.forEach((k, i) => {
        if (saved[i] === undefined) delete process.env[k];
        else process.env[k] = saved[i];
      });
    });

    test('both exported is accepted without touching the filesystem', () => {
      KEYS.forEach((k) => { process.env[k] = 'exported-value'; });
      expect(() => runner.ensureAppCredentials()).not.toThrow();
    });

    test('exporting only one is a hard error naming the missing key', () => {
      process.env[KEYS[0]] = 'exported-value';
      expect(() => runner.ensureAppCredentials()).toThrow(new RegExp(KEYS[1]));
    });

    test('the bypass flag still short-circuits the whole check', () => {
      process.env.MAESTRO_SKIP_ENV_CHECK = '1';
      expect(() => runner.ensureAppCredentials()).not.toThrow();
      delete process.env.MAESTRO_SKIP_ENV_CHECK;
    });
  });


  // TICKET-P9-003 — a floor-only JDK check let JDK 26 through and burnt 10m35s on a Gradle
  // build that could not succeed (JdkImageTransform/jlink on every library module, plus both
  // CMake configure tasks). JDK 25 was measured too: jlink fine, CMake still fails on the
  // JDK 24+ restricted-native-access rule. The bound has to be a range, not a minimum.
  describe('JDK version acceptance', () => {
    test('rejects a JDK older than the Gradle build needs', () => {
      expect(runner.isUsableJavaMajor(11)).toBe(false);
      expect(runner.isUsableJavaMajor(runner.MIN_JAVA_MAJOR - 1)).toBe(false);
    });

    test('rejects a JDK too new for the Android Gradle Plugin', () => {
      expect(runner.isUsableJavaMajor(26)).toBe(false); // observed: 5 Gradle failures
      expect(runner.isUsableJavaMajor(25)).toBe(false); // observed: 2 CMake failures
      expect(runner.isUsableJavaMajor(runner.MAX_JAVA_MAJOR + 1)).toBe(false);
    });

    test('accepts both ends of the supported range', () => {
      expect(runner.isUsableJavaMajor(runner.MIN_JAVA_MAJOR)).toBe(true);
      expect(runner.isUsableJavaMajor(runner.MAX_JAVA_MAJOR)).toBe(true);
    });

    test('parses the major version out of every java -version shape', () => {
      expect(runner.javaMajorVersion('openjdk version "26.0.2" 2026-07-21')).toBe(26);
      expect(runner.javaMajorVersion('openjdk version "25.0.2" 2026-01-20')).toBe(25);
      expect(runner.javaMajorVersion('openjdk version "21.0.3"')).toBe(21);
      expect(runner.javaMajorVersion('java version "1.8.0_401"')).toBe(8);
    });
  });


  // TICKET-P9-003 — a distro can have several JDKs with `default` pointing at the newest,
  // which is the one AGP cannot use. Probing only JAVA_HOME/PATH/JBR made an installed,
  // in-range JDK invisible and told the user to install one they already had.
  describe('system JDK discovery', () => {
    test('finds every java under the given roots, and tolerates absent roots', () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jvms-'));
      for (const name of ['java-21-openjdk', 'java-26-openjdk']) {
        fs.mkdirSync(path.join(root, name, 'bin'), { recursive: true });
        fs.writeFileSync(path.join(root, name, 'bin', 'java'), '');
      }
      fs.mkdirSync(path.join(root, 'not-a-jdk'), { recursive: true });

      const found = runner.systemJavaCandidates([root, '/definitely/not/here']);
      expect(found).toEqual([
        path.join(root, 'java-21-openjdk', 'bin', 'java'),
        path.join(root, 'java-26-openjdk', 'bin', 'java'),
      ]);
    });
  });


  // TICKET-P9-003 — the API-directory match and the Play-Store exclusion are one change,
  // not two. The old scanner matched /^android-(\d+)$/ and an allowlist that between them
  // hid `android-37.1/google_apis_playstore_ps16k`. Widening the match without excluding
  // Play images would make that image selectable — and Maestro's inputText hangs on it
  // indefinitely (measured: 2m59s timeout, vs seconds on android-35;google_apis).
  describe('system image selection', () => {
    function fakeSdk(images) {
      const sdk = fs.mkdtempSync(path.join(os.tmpdir(), 'sdk-'));
      for (const img of images) {
        fs.mkdirSync(path.join(sdk, 'system-images', ...img.split('/'), 'x86_64'), { recursive: true });
      }
      return sdk;
    }

    test('accepts a dotted API directory, which the old digits-only match skipped', () => {
      const sdk = fakeSdk(['android-37.1/google_apis']);
      expect(runner.installedSystemImages(sdk).map((i) => i.image)).toEqual([
        'system-images;android-37.1;google_apis;x86_64',
      ]);
    });

    test('never offers a Play-Store image, whatever its suffix', () => {
      const sdk = fakeSdk([
        'android-37.1/google_apis_playstore_ps16k',
        'android-36/google_apis_playstore',
      ]);
      expect(runner.installedSystemImages(sdk)).toEqual([]);
    });

    test('prefers the newest usable API and ignores Play images beside it', () => {
      const sdk = fakeSdk([
        'android-35/google_apis',
        'android-37.1/google_apis_playstore_ps16k',
        'android-34/default',
      ]);
      expect(runner.installedSystemImages(sdk).map((i) => i.image)).toEqual([
        'system-images;android-35;google_apis;x86_64',
        'system-images;android-34;default;x86_64',
      ]);
    });

    test('an SDK with no system-images directory is empty, not a crash', () => {
      expect(runner.installedSystemImages(fs.mkdtempSync(path.join(os.tmpdir(), 'bare-')))).toEqual([]);
    });
  });


  test('the APK is installed only after the build it came from finished', () => {
    // assembleDebug runs concurrently with the emulator boot, so the ordering that used to
    // be implicit in one function is now a real constraint: installing before `await
    // assembling` would push whatever APK happened to be on disk — silently the previous
    // build's, since adb install of a stale file succeeds.
    const awaited = RUNNER_SRC.indexOf('await assembling;');
    const install = callSiteIndex(RUNNER_SRC, 'installDebugApk');
    expect(awaited).toBeGreaterThan(-1);
    expect(install).toBeGreaterThan(awaited);
  });

  test('the native project is regenerated when the config that produced it changes', () => {
    // Regenerating only when android/ is absent left a stale native project behind after an
    // app.json or dependency change, so the suite exercised a build that no longer matched
    // the source.
    expect(RUNNER_SRC).toMatch(/function ensureNativeProject\(/);
    expect(RUNNER_SRC).toMatch(/PREBUILD_STAMP/);
    expect(RUNNER_SRC).toMatch(/args\.push\('--clean'\)/);
  });


  // TICKET-P9-003 — overlapping the Gradle build with the emulator boot helps on a developer
  // machine and breaks a small CI runner: a cold RN build saturates every core and the
  // emulator never reaches adb inside the boot timeout. Observed on a 2-vCPU GitHub runner.
  describe('build/boot overlap policy', () => {
    const saved = process.env.MAESTRO_OVERLAP_BUILD;
    afterEach(() => {
      if (saved === undefined) delete process.env.MAESTRO_OVERLAP_BUILD;
      else process.env.MAESTRO_OVERLAP_BUILD = saved;
    });

    test('follows the CPU count by default', () => {
      delete process.env.MAESTRO_OVERLAP_BUILD;
      expect(runner.canOverlapBuildAndBoot()).toBe(runner.cpuCount() >= 4);
    });

    test('MAESTRO_OVERLAP_BUILD forces the decision either way', () => {
      process.env.MAESTRO_OVERLAP_BUILD = '0';
      expect(runner.canOverlapBuildAndBoot()).toBe(false);
      process.env.MAESTRO_OVERLAP_BUILD = '1';
      expect(runner.canOverlapBuildAndBoot()).toBe(true);
    });

    test('both paths still install only after the build they came from', () => {
      // The sequential branch awaits assembleDebug directly; the parallel one awaits the
      // pending promise. Either way the install must follow, or a stale APK gets pushed.
      expect(RUNNER_SRC).toMatch(/await assembling;/);
      // Matched on the call, not its argument list — the signature gained a target-ABI
      // parameter and the ordering property this guards is unrelated to it.
      expect(RUNNER_SRC).toMatch(/await assembleDebug\(/);
      const install = callSiteIndex(RUNNER_SRC, 'installDebugApk');
      expect(install).toBeGreaterThan(RUNNER_SRC.indexOf('await assembling;'));
      expect(install).toBeGreaterThan(RUNNER_SRC.indexOf('await assembleDebug('));
    });
  });


  // TICKET-P9-003 — avdmanager writes to $ANDROID_SDK_HOME/.android/avd while the emulator
  // searches $ANDROID_SDK_HOME/avd, so on a machine with ANDROID_SDK_HOME set (GitHub's
  // hosted runners) creation reported success and the boot failed with "Unknown AVD name",
  // then sat until the boot timeout. Both honour ANDROID_AVD_HOME first, so every tool that
  // touches an AVD must be handed the same one.
  describe('AVD home is pinned for every tool', () => {
    test('creation, listing and boot all pass ANDROID_AVD_HOME', () => {
      expect(RUNNER_SRC).toMatch(/function avdHome\(\)/);
      // avdmanager (via toolEnv), `emulator -list-avds`, and the boot spawn.
      const uses = RUNNER_SRC.match(/ANDROID_AVD_HOME: avdHome\(\)/g) || [];
      expect(uses.length).toBeGreaterThanOrEqual(3);
    });

    test('the AVD home is created before avdmanager runs', () => {
      const mkdir = RUNNER_SRC.indexOf('fs.mkdirSync(avdHome()');
      const create = RUNNER_SRC.indexOf('create avd');
      expect(mkdir).toBeGreaterThan(-1);
      expect(create).toBeGreaterThan(mkdir);
    });
  });


  // TICKET-P9-003 — RN builds all four ABIs by default; an emulator runs one. Building only
  // the ABI we are about to boot is the largest saving available (a cold CI build measured
  // 16m46s with all four). It must be *derived*: ensureAvd falls back to whatever AVD exists,
  // so on an ARM host that is arm64-v8a, and a hardcoded x86_64 APK would install and then
  // crash for want of native libraries.
  describe('target ABI', () => {
    const saved = process.env.ANDROID_AVD_HOME;
    afterEach(() => {
      if (saved === undefined) delete process.env.ANDROID_AVD_HOME;
      else process.env.ANDROID_AVD_HOME = saved;
    });

    function fakeAvd(name, abi, { pointerTo = null } = {}) {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'avds-'));
      const dir = pointerTo || path.join(home, `${name}.avd`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'config.ini'), `hw.cpu.arch=x86_64\nabi.type=${abi}\n`);
      if (pointerTo) fs.writeFileSync(path.join(home, `${name}.ini`), `path=${pointerTo}\n`);
      process.env.ANDROID_AVD_HOME = home;
      return home;
    }

    test('reads abi.type from the AVD that will boot', () => {
      fakeAvd('emu', 'x86_64');
      expect(runner.avdAbi('emu')).toBe('x86_64');
    });

    test('reports arm64 for an arm64 AVD rather than assuming x86_64', () => {
      fakeAvd('emu', 'arm64-v8a');
      expect(runner.avdAbi('emu')).toBe('arm64-v8a');
    });

    test('follows the .ini pointer when the AVD lives elsewhere', () => {
      const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'elsewhere-'));
      fakeAvd('emu', 'x86', { pointerTo: elsewhere });
      expect(runner.avdAbi('emu')).toBe('x86');
    });

    test('returns null when it cannot tell, so the build covers every ABI', () => {
      fakeAvd('emu', 'x86_64');
      expect(runner.avdAbi('missing')).toBeNull();
    });

    test('the flag is passed only when the ABI is known', () => {
      expect(RUNNER_SRC).toMatch(/-PreactNativeArchitectures=\$\{abi\}/);
      const guarded = /if \(abi\) \{[\s\S]{0,200}-PreactNativeArchitectures/.test(RUNNER_SRC);
      expect(guarded).toBe(true);
    });
  });


  // TICKET-P9-003 — a daemon is valuable locally (warm builds in seconds) and pointless on a
  // CI VM that is discarded straight after. `gradlew --stop` was rejected as the fix: it kills
  // every daemon for the Gradle version, including a developer's IDE ones.
  describe('Gradle daemon policy', () => {
    test('the daemon is disabled on CI only, and never via --stop', () => {
      expect(RUNNER_SRC).toMatch(/if \(process\.env\.CI\) gradleArgs\.push\('--no-daemon'\)/);
      expect(codeOnly(RUNNER_SRC)).not.toMatch(/--stop/);
    });
  });


  // TICKET-P9-003 — the AVD restored from CI's cache read as ABI-less while a freshly created
  // one read fine, which silently disabled the single-ABI build (correct, ~3x slower, and
  // green either way). The config is not missing the keys: it is written by a different
  // writer, one that pads the separator. Parse tolerantly, and consult more than one key.
  describe('target ABI derivation', () => {
    const saved = process.env.ANDROID_AVD_HOME;
    afterEach(() => {
      if (saved === undefined) delete process.env.ANDROID_AVD_HOME;
      else process.env.ANDROID_AVD_HOME = saved;
    });

    function avdWithConfig(body, name = 'emu') {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'abi-'));
      fs.mkdirSync(path.join(home, `${name}.avd`), { recursive: true });
      fs.writeFileSync(path.join(home, `${name}.avd`, 'config.ini'), body);
      process.env.ANDROID_AVD_HOME = home;
      return home;
    }

    test('prefers abi.type when present', () => {
      avdWithConfig('abi.type=x86_64\nhw.cpu.arch=arm64\n');
      expect(runner.avdAbi('emu')).toBe('x86_64');
    });

    test('falls back to image.sysdir.1 — the shape CI restores from cache', () => {
      avdWithConfig('hw.cpu.arch=x86_64\nimage.sysdir.1=system-images/android-35/google_apis/x86_64/\n');
      expect(runner.avdAbi('emu')).toBe('x86_64');
    });

    test('image.sysdir.1 yields the Gradle spelling for arm, not the coarse one', () => {
      avdWithConfig('image.sysdir.1=system-images/android-35/google_apis/arm64-v8a/\n');
      expect(runner.avdAbi('emu')).toBe('arm64-v8a');
    });

    test('maps hw.cpu.arch when it is the only source', () => {
      avdWithConfig('hw.cpu.arch=arm64\n');
      expect(runner.avdAbi('emu')).toBe('arm64-v8a');
    });

    test('returns null when no source is usable, so every ABI is built', () => {
      avdWithConfig('tag.id=google_apis\n');
      expect(runner.avdAbi('emu')).toBeNull();
    });

    test('never returns a value Gradle would not accept', () => {
      avdWithConfig('abi.type=nonsense\nhw.cpu.arch=also-nonsense\n');
      expect(runner.avdAbi('emu')).toBeNull();
    });

    // TICKET-P9-003 — the actual reason CI's restored AVD read as ABI-less. `avdmanager`
    // writes `abi.type=x86_64`; the emulator's own INI writer pads the separator, which a
    // `^key=(.+)$` pattern does not match. Compare any booted AVD's hardware-qemu.ini.
    test('accepts the padded separator the emulator writes', () => {
      avdWithConfig('PlayStore.enabled = no\nabi.type = x86_64\n');
      expect(runner.avdAbi('emu')).toBe('x86_64');
    });

    test('accepts a padded image.sysdir.1 too', () => {
      avdWithConfig('image.sysdir.1 = system-images/android-35/google_apis/arm64-v8a/\n');
      expect(runner.avdAbi('emu')).toBe('arm64-v8a');
    });

    // The emulator writes hardware-qemu.ini on every boot, so it is always present in an AVD
    // restored from CI's cache — the one case where config.ini has proven unreliable.
    test('falls back to hardware-qemu.ini when config.ini carries no ABI at all', () => {
      const home = avdWithConfig('tag.id=google_apis\ntarget=android-35\n');
      fs.writeFileSync(
        path.join(home, 'emu.avd', 'hardware-qemu.ini'),
        'hw.cpu.arch = x86_64\nhw.cpu.ncore = 4\n'
      );
      expect(runner.avdAbi('emu')).toBe('x86_64');
    });

    // A silent fallback cost a full extra build before it was noticed; a repeat has to be
    // diagnosable from the CI log alone, without another round-trip.
    test('names the keys the config does carry when it gives up', () => {
      avdWithConfig('tag.id=google_apis\ntarget=android-35\n');
      const warnings = [];
      const spy = jest
        .spyOn(console, 'warn')
        .mockImplementation((...args) => warnings.push(args.join(' ')));
      try {
        expect(runner.avdAbi('emu')).toBeNull();
      } finally {
        spy.mockRestore();
      }
      expect(warnings.join('\n')).toMatch(/tag\.id, target/);
    });
  });

  // A debug APK loads its JS from Metro, so CI reuses one across runs whose native inputs are
  // unchanged (test-native-e2e.yml keys the cache on @expo/fingerprint). The runner's half of
  // that contract: refuse an APK that can't be right, and never let a failed build out.
  describe('prebuilt APK reuse (MAESTRO_APK / MAESTRO_APK_OUT)', () => {
    const saved = process.env.MAESTRO_APK;
    afterEach(() => {
      if (saved === undefined) delete process.env.MAESTRO_APK;
      else process.env.MAESTRO_APK = saved;
    });

    /** A stand-in APK: only the zip entry names matter to the ABI check. */
    function fakeApk(entries) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-apk-'));
      const apk = path.join(dir, 'app-debug.apk');
      fs.writeFileSync(apk, `PK\u0003\u0004${entries.join('\0')}\0`);
      return apk;
    }

    test('unset means build as usual', () => {
      delete process.env.MAESTRO_APK;
      expect(runner.resolvePrebuiltApk('x86_64')).toBeNull();
    });

    test('a missing file is a hard error, not a silent rebuild', () => {
      process.env.MAESTRO_APK = path.join(os.tmpdir(), 'no-such-dir', 'app-debug.apk');
      expect(() => runner.resolvePrebuiltApk('x86_64')).toThrow(runner.RunnerError);
      expect(() => runner.resolvePrebuiltApk('x86_64')).toThrow(/does not exist/);
    });

    test('an APK without the AVD ABI is refused before anything boots', () => {
      process.env.MAESTRO_APK = fakeApk(['lib/arm64-v8a/libreactnative.so', 'classes.dex']);
      expect(() => runner.resolvePrebuiltApk('x86_64')).toThrow(/no native libraries for x86_64/);
    });

    test('an APK carrying the AVD ABI is accepted as an absolute path', () => {
      const apk = fakeApk(['lib/x86_64/libreactnative.so', 'classes.dex']);
      process.env.MAESTRO_APK = path.relative(process.cwd(), apk);
      expect(runner.resolvePrebuiltApk('x86_64')).toBe(apk);
    });

    test('an unknown AVD ABI skips the check rather than refusing every APK', () => {
      process.env.MAESTRO_APK = fakeApk(['lib/arm64-v8a/libreactnative.so']);
      expect(runner.resolvePrebuiltApk(null)).toBe(process.env.MAESTRO_APK);
    });

    test('the prebuilt branch skips the build and installs the prebuilt file', () => {
      const code = codeOnly(RUNNER_SRC);
      const branch = code.slice(code.indexOf('if (prebuiltApk) {'), code.indexOf('} else if (canOverlapBuildAndBoot())'));
      expect(branch).toMatch(/bootEmulator\(/);
      expect(branch).not.toMatch(/assembleDebug\(/);
      expect(code).toMatch(/installDebugApk\(sdk, serial, prebuiltApk \|\| DEBUG_APK\)/);
      // Resolved with the prerequisites, so a bad path fails in a second, not after the boot.
      expect(code.indexOf('resolvePrebuiltApk(targetAbi)')).toBeLessThan(code.indexOf('MAESTRO_PREREQS_ONLY'));
    });

    test('a built APK is exported only after Gradle and the existence check succeeded', () => {
      const code = codeOnly(RUNNER_SRC);
      const body = code.slice(code.indexOf('async function assembleDebug('), code.indexOf('function exportBuiltApk('));
      const exported = body.indexOf('exportBuiltApk()');
      expect(exported).toBeGreaterThan(body.indexOf('Gradle :app:assembleDebug failed'));
      expect(exported).toBeGreaterThan(body.indexOf('Gradle reported success but'));
    });
  });

  // Apple Silicon / macOS support — the runner was hardcoded to x86_64 (default image,
  // discovery, sdkmanager hints) and only probed Linux-shaped JDK/SDK locations. These three
  // scenarios are the ones that matter: macOS arm64 (the owner's actual machine), macOS with no
  // JDK at all (so the failure path stays clear, never silently empty), and Linux x64 unchanged
  // (so CI, which never sets a platform override, keeps its existing behaviour byte-for-byte).
  describe('host arch awareness (Apple Silicon)', () => {
    test('the default system image follows the host ABI, not a hardcoded x86_64', () => {
      expect(runner.abiForArch('arm64')).toBe('arm64-v8a');
      expect(runner.abiForArch('x64')).toBe('x86_64');
      expect(runner.abiForArch('ia32')).toBeNull();

      expect(runner.defaultSystemImage('arm64')).toBe('system-images;android-35;google_apis;arm64-v8a');
      // Linux x64 (and CI) unchanged: the exact string this suite always booted.
      expect(runner.defaultSystemImage('x64')).toBe('system-images;android-35;google_apis;x86_64');
    });

    test('installedSystemImages discovers arm64-v8a images when asked for that ABI', () => {
      const sdk = fs.mkdtempSync(path.join(os.tmpdir(), 'arm-sdk-'));
      fs.mkdirSync(path.join(sdk, 'system-images', 'android-35', 'google_apis', 'arm64-v8a'), { recursive: true });
      fs.mkdirSync(path.join(sdk, 'system-images', 'android-35', 'google_apis', 'x86_64'), { recursive: true });

      expect(runner.installedSystemImages(sdk, 'arm64-v8a').map((i) => i.image)).toEqual([
        'system-images;android-35;google_apis;arm64-v8a',
      ]);
      // Default (no abi argument) is unchanged — still x86_64, the historical/CI behaviour.
      expect(runner.installedSystemImages(sdk).map((i) => i.image)).toEqual([
        'system-images;android-35;google_apis;x86_64',
      ]);
    });

    test('Android SDK candidates add the macOS default path ahead of the Linux one', () => {
      const home = '/Users/dev';
      const mac = runner.androidSdkCandidates('darwin', home);
      expect(mac[0]).toBe(path.join(home, 'Library', 'Android', 'sdk'));
      expect(mac).toEqual(expect.arrayContaining([path.join(home, 'Android', 'Sdk')]));

      // Linux unchanged: the exact candidate list this suite always probed.
      const linux = runner.androidSdkCandidates('linux', home);
      expect(linux).toEqual([
        path.join(home, 'Android', 'Sdk'),
        '/usr/local/lib/android/sdk',
        '/usr/local/android-sdk',
        '/opt/android-sdk',
        '/opt/android/sdk',
      ]);
      expect(linux).not.toContain(path.join(home, 'Library', 'Android', 'sdk'));
    });

    function fakeFs(tree) {
      // `tree`: Map of dir -> array of entry names (readdirSync), plus a Set of paths that exist.
      return {
        readdirSync: (p) => {
          if (tree.dirs.has(p)) return tree.dirs.get(p);
          const err = new Error(`ENOENT: ${p}`);
          err.code = 'ENOENT';
          throw err;
        },
        existsSync: (p) => tree.files.has(p),
      };
    }

    test('macOS JVM discovery reads /Library/Java/JavaVirtualMachines, the .jdk bundle layout', () => {
      const root = '/Library/Java/JavaVirtualMachines';
      const java = path.join(root, 'temurin-21.jdk', 'Contents', 'Home', 'bin', 'java');
      const fsImpl = fakeFs({
        dirs: new Map([[root, ['temurin-21.jdk', 'not-a-jdk']]]),
        files: new Set([java]),
      });
      expect(runner.macJvmCandidates(fsImpl)).toEqual([java]);
    });

    test('macOS without a JDK at all: every macOS source comes back empty, not an error', () => {
      const fsImpl = fakeFs({ dirs: new Map(), files: new Set() });
      expect(runner.macJvmCandidates(fsImpl)).toEqual([]);
      expect(runner.homebrewJavaCandidates('/Users/dev', fsImpl)).toEqual([]);
      // The full composed list falls back to the static candidates only — no crash, no
      // fabricated path — when platform is darwin, env carries no JAVA_HOME, and fs finds
      // nothing anywhere this function looks.
      const list = runner.javaCandidateList('darwin', '/Users/dev', {}, fsImpl);
      expect(list).toEqual([
        'java',
        path.join('/Users/dev', 'android-studio', 'jbr', 'bin', 'java'),
        '/Applications/Android Studio.app/Contents/jbr/Contents/Home/bin/java',
      ]);
    });

    test('Homebrew JVM discovery covers Apple Silicon, Intel and a home-directory prefix', () => {
      const home = '/Users/dev';
      for (const prefix of runner.homebrewPrefixes(home)) {
        expect([ '/opt/homebrew', '/usr/local', path.join(home, '.homebrew') ]).toContain(prefix);
      }
      const prefix = '/opt/homebrew';
      const javaBundle = path.join(prefix, 'opt', 'openjdk@21', 'libexec', 'openjdk.jdk', 'Contents', 'Home', 'bin', 'java');
      const fsImpl = fakeFs({
        dirs: new Map([[path.join(prefix, 'opt'), ['openjdk@21', 'something-else']]]),
        files: new Set([javaBundle]),
      });
      expect(runner.homebrewJavaCandidates(home, fsImpl)).toEqual([javaBundle]);
    });

    test('a Homebrew JVM is actually wired into the composed javaCandidateList, not just reachable in isolation', () => {
      // homebrewJavaCandidates() finding the right path is necessary but not sufficient —
      // javaCandidateList() has to actually call it and splice the result in. Testing the two
      // functions only in isolation would miss a composed list that silently drops the source.
      const home = '/Users/dev';
      const prefix = '/opt/homebrew';
      const javaBundle = path.join(prefix, 'opt', 'openjdk@21', 'libexec', 'openjdk.jdk', 'Contents', 'Home', 'bin', 'java');
      const fsImpl = fakeFs({
        dirs: new Map([[path.join(prefix, 'opt'), ['openjdk@21']]]),
        files: new Set([javaBundle]),
      });
      const list = runner.javaCandidateList('darwin', home, {}, fsImpl);
      expect(list).toContain(javaBundle);
    });

    test('javaCandidateList on Linux x64 is unchanged — no macOS-only sources leak in', () => {
      const list = runner.javaCandidateList('linux', '/home/dev', { JAVA_HOME: '/usr/lib/jvm/x' });
      expect(list[0]).toBe(path.join('/usr/lib/jvm/x', 'bin', 'java'));
      expect(list).toContain('java');
      expect(list).toContain('/opt/android-studio/jbr/bin/java');
      // No Homebrew/.jdk-bundle paths — those only make sense on macOS.
      expect(list.some((p) => p.includes('Library/Java/JavaVirtualMachines'))).toBe(false);
      expect(list.some((p) => p.includes('openjdk.jdk'))).toBe(false);
    });

    test('parses /usr/libexec/java_home -V output into JAVA_HOME paths', () => {
      const output = [
        'Matching Java Virtual Machines (2):',
        '    21.0.1 (arm64) "Eclipse Adoptium" - "OpenJDK 21.0.1" /Library/Java/JavaVirtualMachines/temurin-21.jdk/Contents/Home',
        '    17.0.9 (arm64) "Eclipse Adoptium" - "OpenJDK 17.0.9" /Library/Java/JavaVirtualMachines/temurin-17.jdk/Contents/Home',
        '/Library/Java/JavaVirtualMachines/temurin-21.jdk/Contents/Home',
        '',
      ].join('\n');
      expect(runner.parseJavaHomeDashV(output)).toEqual([
        '/Library/Java/JavaVirtualMachines/temurin-21.jdk/Contents/Home',
        '/Library/Java/JavaVirtualMachines/temurin-17.jdk/Contents/Home',
      ]);
    });

    test('a platform-aware JDK install hint distinguishes macOS from Linux', () => {
      expect(runner.javaInstallHint('darwin')).toMatch(/brew install/);
      expect(runner.javaInstallHint('linux')).toMatch(/apt install|pacman/);
    });

    test('GPU mode: software rendering on Linux/CI, host-accelerated "auto" on macOS, override wins either way', () => {
      expect(runner.gpuModeForPlatform('linux', undefined)).toBe('swiftshader_indirect');
      expect(runner.gpuModeForPlatform('darwin', undefined)).toBe('auto');
      expect(runner.gpuModeForPlatform('darwin', 'swiftshader_indirect')).toBe('swiftshader_indirect');
      expect(runner.gpuModeForPlatform('linux', 'host')).toBe('host');
    });
  });

  // Reusing an already-running emulator (Apple Silicon support): a Mac owner starts the AVD
  // themselves from Android Studio, so this script must find and use it rather than booting a
  // second one — and must never be the one to shut down an emulator it did not start.
  describe('reusing an already-running emulator', () => {
    test('exactly one booted emulator, nothing explicit: reuse it', () => {
      expect(
        runner.decideEmulatorReuse({ bootedSerials: ['emulator-5554'], explicitAvdRequested: false, explicitSerial: null })
      ).toEqual({ mode: 'reuse', serial: 'emulator-5554' });
    });

    test('an explicit MAESTRO_AVD opts out of reuse, same as it opts ensureAvd() out of its own fallback', () => {
      expect(
        runner.decideEmulatorReuse({ bootedSerials: ['emulator-5554'], explicitAvdRequested: true, explicitSerial: null })
      ).toEqual({ mode: 'boot' });
      // MAESTRO_AVD wins even if MAESTRO_SERIAL was also (contradictorily) set.
      expect(
        runner.decideEmulatorReuse({ bootedSerials: ['emulator-5554'], explicitAvdRequested: true, explicitSerial: 'emulator-5554' })
      ).toEqual({ mode: 'boot' });
    });

    test('nothing running means nothing to reuse', () => {
      expect(
        runner.decideEmulatorReuse({ bootedSerials: [], explicitAvdRequested: false, explicitSerial: null })
      ).toEqual({ mode: 'boot' });
    });

    test('more than one booted emulator with no explicit pick is ambiguous, not a silent guess', () => {
      expect(
        runner.decideEmulatorReuse({
          bootedSerials: ['emulator-5554', 'emulator-5556'],
          explicitAvdRequested: false,
          explicitSerial: null,
        })
      ).toEqual({ mode: 'ambiguous', serials: ['emulator-5554', 'emulator-5556'] });
    });

    test('MAESTRO_SERIAL disambiguates between multiple booted emulators', () => {
      expect(
        runner.decideEmulatorReuse({
          bootedSerials: ['emulator-5554', 'emulator-5556'],
          explicitAvdRequested: false,
          explicitSerial: 'emulator-5556',
        })
      ).toEqual({ mode: 'reuse', serial: 'emulator-5556' });
    });

    test('MAESTRO_SERIAL naming a serial that is not booted is reported, not silently ignored', () => {
      expect(
        runner.decideEmulatorReuse({
          bootedSerials: ['emulator-5554'],
          explicitAvdRequested: false,
          explicitSerial: 'emulator-9999',
        })
      ).toEqual({ mode: 'serial-not-found', serial: 'emulator-9999' });
    });

    /** A fake `adb` binary whose behaviour depends on the arguments it was called with. */
    function fakeAdbSdk({ devicesOutput, bootedSerials = [], abiBySerial = {}, avdNameBySerial = {} }) {
      const sdk = fs.mkdtempSync(path.join(os.tmpdir(), 'reuse-sdk-'));
      fs.mkdirSync(path.join(sdk, 'platform-tools'), { recursive: true });
      const bin = path.join(sdk, 'platform-tools', 'adb');
      const script = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'devices') {
  process.stdout.write(${JSON.stringify(devicesOutput)});
  process.exit(0);
}
// args: [-s, <serial>, shell, getprop, <prop>] or [-s, <serial>, emu, avd, name] or
// [-s, <serial>, reverse, '--remove', 'tcp:PORT']
const serial = args[0] === '-s' ? args[1] : null;
const rest = args[0] === '-s' ? args.slice(2) : args;
if (rest[0] === 'emu' && rest[1] === 'avd' && rest[2] === 'name') {
  const name = ${JSON.stringify(avdNameBySerial)}[serial];
  process.stdout.write(name ? name + '\\nOK\\n' : 'KO: no such device\\n');
  process.exit(name ? 0 : 1);
}
if (rest[0] === 'reverse') { process.exit(0); }
const prop = args[args.length - 1];
if (prop === 'sys.boot_completed') {
  process.stdout.write(${JSON.stringify(bootedSerials)}.includes(serial) ? '1\\n' : '0\\n');
  process.exit(0);
}
if (prop === 'ro.product.cpu.abi') {
  process.stdout.write((${JSON.stringify(abiBySerial)}[serial] || '') + '\\n');
  process.exit(0);
}
process.exit(1);
`;
      fs.writeFileSync(bin, script);
      fs.chmodSync(bin, 0o755);
      return sdk;
    }

    test('listBootedEmulatorSerials only reports emulator-* serials that answer boot_completed=1', () => {
      const sdk = fakeAdbSdk({
        devicesOutput: 'List of devices attached\nemulator-5554\tdevice\nemulator-5556\tdevice\n\n',
        bootedSerials: ['emulator-5554'],
      });
      expect(runner.listBootedEmulatorSerials(sdk)).toEqual(['emulator-5554']);
    });

    test('a physical phone (a non emulator-* serial) is never offered for reuse', () => {
      const sdk = fakeAdbSdk({
        devicesOutput: 'List of devices attached\nR58N90ABCDE\tdevice\n\n',
        bootedSerials: ['R58N90ABCDE'], // even if it answered boot_completed, it is not emulator-*
      });
      expect(runner.listBootedEmulatorSerials(sdk)).toEqual([]);
    });

    test('abiFromRunningDevice reads the live device, not an AVD config file on disk', () => {
      const sdk = fakeAdbSdk({
        devicesOutput: 'List of devices attached\nemulator-5554\tdevice\n\n',
        bootedSerials: ['emulator-5554'],
        abiBySerial: { 'emulator-5554': 'arm64-v8a' },
      });
      expect(runner.abiFromRunningDevice(sdk, 'emulator-5554')).toBe('arm64-v8a');
    });

    test('abiFromRunningDevice returns null for a value Gradle would not accept, not a crash', () => {
      const sdk = fakeAdbSdk({
        devicesOutput: 'List of devices attached\nemulator-5554\tdevice\n\n',
        bootedSerials: ['emulator-5554'],
        abiBySerial: { 'emulator-5554': 'nonsense' },
      });
      expect(runner.abiFromRunningDevice(sdk, 'emulator-5554')).toBeNull();
    });

    // The owner's own daily-driver emulator is a Play-Store image (arm64-v8a, API 37) — the
    // flavour this script deliberately refuses to CREATE (Maestro's inputText hangs on it), but
    // reuse must still accept it: nothing in the reuse path reads USABLE_IMAGE_FLAVORS.
    test('reuse accepts a Play-Store-image device the same as any other emulator', () => {
      const sdk = fakeAdbSdk({
        devicesOutput: 'List of devices attached\nemulator-5554\tdevice\n\n',
        bootedSerials: ['emulator-5554'],
        abiBySerial: { 'emulator-5554': 'arm64-v8a' },
      });
      expect(runner.listBootedEmulatorSerials(sdk)).toEqual(['emulator-5554']);
      expect(runner.abiFromRunningDevice(sdk, 'emulator-5554')).toBe('arm64-v8a');
      expect(
        runner.decideEmulatorReuse({ bootedSerials: ['emulator-5554'], explicitAvdRequested: false, explicitSerial: null })
      ).toEqual({ mode: 'reuse', serial: 'emulator-5554' });
    });

    test('avdNameOfRunningDevice reads the emulator console name, not a guess', () => {
      const sdk = fakeAdbSdk({
        devicesOutput: 'List of devices attached\nemulator-5554\tdevice\n\n',
        bootedSerials: ['emulator-5554'],
        avdNameBySerial: { 'emulator-5554': 'breadsheet-e2e' },
      });
      expect(runner.avdNameOfRunningDevice(sdk, 'emulator-5554')).toBe('breadsheet-e2e');
      expect(runner.avdNameOfRunningDevice(sdk, 'emulator-9999')).toBeNull();
    });

    describe('teardown, for both startedEmulator values', () => {
      /** A fake `adb` that records every call so a test can assert what was (not) run. */
      function fakeAdbRecorder() {
        const sdk = fs.mkdtempSync(path.join(os.tmpdir(), 'teardown-sdk-'));
        fs.mkdirSync(path.join(sdk, 'platform-tools'), { recursive: true });
        const bin = path.join(sdk, 'platform-tools', 'adb');
        const log = path.join(sdk, 'calls.jsonl');
        fs.writeFileSync(
          bin,
          `#!/usr/bin/env node\nrequire('fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');\nprocess.exit(0);\n`
        );
        fs.chmodSync(bin, 0o755);
        return { sdk, readCalls: () => fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) };
      }

      test('startedEmulator: true kills the emulator and does not touch adb reverse', () => {
        const { sdk, readCalls } = fakeAdbRecorder();
        runner.teardown(sdk, 'emulator-5554', null, null, { startedEmulator: true });
        const calls = readCalls();
        expect(calls).toContainEqual(['-s', 'emulator-5554', 'emu', 'kill']);
        expect(calls.some((c) => c.includes('reverse'))).toBe(false);
      });

      test('startedEmulator: false never kills the emulator, and removes the port forward instead', () => {
        const { sdk, readCalls } = fakeAdbRecorder();
        runner.teardown(sdk, 'emulator-5554', null, null, { startedEmulator: false });
        const calls = readCalls();
        expect(calls.some((c) => c.includes('kill'))).toBe(false);
        // The default Metro port (no MAESTRO_METRO_PORT set anywhere in this test run).
        expect(calls).toContainEqual(['-s', 'emulator-5554', 'reverse', '--remove', 'tcp:8081']);
      });
    });

    test('reuse never boots a second emulator (structural: the reuseSerial branch never calls bootEmulator)', () => {
      const code = codeOnly(RUNNER_SRC);
      // Two `if (reuseSerial) {` occurrences exist (the earlier ABI-determination one and this
      // try-block one); anchor on the one immediately followed by the build-only logic. The
      // blank line between them is the stripped-comment artefact `codeOnly` leaves behind.
      const start = code.indexOf('if (reuseSerial) {\n\n      if (!prebuiltApk) await assembleDebug(');
      expect(start).toBeGreaterThan(-1);
      const branch = code.slice(start, code.indexOf('} else if (prebuiltApk) {', start));
      expect(branch).not.toMatch(/bootEmulator\(/);
      expect(branch).toMatch(/assembleDebug\(/);
    });

    test("main() never boots when reuse is available, and never leaves a reused emulator's ABI unread", () => {
      const code = codeOnly(RUNNER_SRC);
      expect(code).toMatch(/const reuseDecision = decideEmulatorReuse\(/);
      expect(code).toMatch(/if \(reuseSerial\) \{/);
      expect(code).toMatch(/targetAbi = abiFromRunningDevice\(sdk, reuseSerial\)/);
    });

    test('main() calls assertNoAvdNameCollision() before booting (structural: still wired in)', () => {
      expect(codeOnly(RUNNER_SRC)).toMatch(
        /assertNoAvdNameCollision\(\{ sdk, explicitAvdRequested, bootedSerials, avdName: AVD_NAME \}\);/
      );
    });

    test('an explicitly-requested AVD that is already running actually throws — behaviour, not source text', () => {
      // A prior version of this test only pattern-matched the source around the call site, so
      // changing the call from `fail(...)` to `warn(...)` (same message, same surrounding
      // structure) would have passed it right along with a silent regression back to "wait out
      // the full boot timeout instead of failing fast". Only asserting the actual throw closes
      // that gap.
      const sdk = fakeAdbSdk({
        devicesOutput: 'List of devices attached\nemulator-5554\tdevice\n\n',
        bootedSerials: ['emulator-5554'],
        avdNameBySerial: { 'emulator-5554': 'breadsheet-e2e' },
      });

      expect(() =>
        runner.assertNoAvdNameCollision({
          sdk,
          explicitAvdRequested: true,
          bootedSerials: ['emulator-5554'],
          avdName: 'breadsheet-e2e',
        })
      ).toThrow(runner.RunnerError);

      // A different AVD name booted under the same serial — no collision, must not throw.
      expect(() =>
        runner.assertNoAvdNameCollision({
          sdk,
          explicitAvdRequested: true,
          bootedSerials: ['emulator-5554'],
          avdName: 'some-other-avd',
        })
      ).not.toThrow();

      // MAESTRO_AVD was never set — the check doesn't even run, collision or not.
      expect(() =>
        runner.assertNoAvdNameCollision({
          sdk,
          explicitAvdRequested: false,
          bootedSerials: ['emulator-5554'],
          avdName: 'breadsheet-e2e',
        })
      ).not.toThrow();
    });
  });

  // qa-output/<timestamp>/ at the repo root — a readable run record (screenshots, Maestro's
  // own report, our emulator/Metro logs, a secrets-free summary.json) for every run, pass or
  // fail, without hunting through ~/.maestro or the gitignored e2e/maestro/artifacts/.
  describe('qa-output capture', () => {
    test('timestamps are filesystem-safe (no colons)', () => {
      const slug = runner.timestampSlug(new Date('2026-12-24T10:30:00.000Z'));
      expect(slug).toBe('2026-12-24T10-30-00-000Z');
      expect(slug).not.toMatch(/[:]/);
    });

    test('parses pass/fail per flow out of a JUnit report, without an XML dependency', () => {
      const xml = `<?xml version="1.0"?>
<testsuites>
  <testsuite name="e2e/maestro">
    <testcase name="barcode-scan.yaml" time="12.3" />
    <testcase name="manual-entry.yaml" time="8.1">
      <failure message="element not found">stack trace here</failure>
    </testcase>
  </testsuite>
</testsuites>`;
      expect(runner.parseJUnitFlowResults(xml)).toEqual([
        { name: 'barcode-scan.yaml', passed: true },
        { name: 'manual-entry.yaml', passed: false },
      ]);
    });

    test('a testcase with status="skipped" is never counted as passed', () => {
      // Maestro can skip a flow (e.g. a prior flow in the same run crashed the app). A naive
      // "no <failure>/<error> child → passed" reading would credit a skipped flow as a pass.
      const xml = `<?xml version="1.0"?>
<testsuites>
  <testsuite name="e2e/maestro">
    <testcase name="barcode-scan.yaml" status="passed" time="12.3" />
    <testcase name="manual-entry.yaml" status="skipped" time="0.0" />
  </testsuite>
</testsuites>`;
      expect(runner.parseJUnitFlowResults(xml)).toEqual([
        { name: 'barcode-scan.yaml', passed: true },
        { name: 'manual-entry.yaml', passed: false },
      ]);
    });

    test('an unparsable/missing report yields no flow list rather than a crash', () => {
      expect(runner.parseJUnitFlowResults('')).toEqual([]);
      expect(runner.parseJUnitFlowResults(undefined)).toEqual([]);
    });

    test('qa-output/ lives at the repo root (a sibling of bread-sheet-app/), not inside it', () => {
      expect(runner.REPO_ROOT).toBe(path.resolve(ROOT, '..'));
      expect(runner.QA_OUTPUT_ROOT).toBe(path.join(runner.REPO_ROOT, 'qa-output'));
    });

    test('root .gitignore excludes qa-output/', () => {
      const gitignore = fs.readFileSync(path.join(runner.REPO_ROOT, '.gitignore'), 'utf8');
      expect(gitignore).toMatch(/(^|\n)\/?qa-output\//);
    });

    /**
     * Every collectQaOutput test below passes its own `outputRoot`/`maestroTestsRoot`/
     * `artifactsDir`/`junitReportPath` — real temp directories, never the real repo's
     * `qa-output/` or the real `~/.maestro/tests`. `npm test` must be able to run on a machine
     * with no Maestro installed and no home-directory `.maestro` at all without ever reading or
     * writing either.
     */
    function fakeQaRoots() {
      const base = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-roots-'));
      return {
        outputRoot: path.join(base, 'qa-output'),
        maestroTestsRoot: path.join(base, 'maestro-tests'),
        artifactsDir: path.join(base, 'artifacts'),
        junitReportPath: path.join(base, 'artifacts', 'maestro-report.xml'),
      };
    }

    test('collectQaOutput writes a summary.json with a fixed set of top-level keys, and never throws', () => {
      const roots = fakeQaRoots();
      const timestamp = `test-${Date.now()}`;

      // A mutation once added `env: process.env` to the summary object and every existing test
      // still passed — only an exact-keys check catches an unreviewed field slipping in. Fake
      // secret-shaped env values set here would show up immediately if that regressed.
      const savedUrl = process.env.EXPO_PUBLIC_SUPABASE_URL;
      const savedKey = process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY;
      process.env.EXPO_PUBLIC_SUPABASE_URL = 'https://totally-fake-project.supabase.co';
      process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY = 'sb_publishable_FAKE_SECRET_VALUE';
      try {
        expect(() =>
          runner.collectQaOutput({
            timestamp,
            maestroPath: null,
            javaPath: null,
            serial: null,
            apiLevel: '35',
            avdLabel: 'breadsheet-e2e',
            targetAbi: 'arm64-v8a',
            exitCode: 1,
            reusedExistingEmulator: false,
            ranFlows: false,
            ...roots,
          })
        ).not.toThrow();

        const summaryPath = path.join(roots.outputRoot, timestamp, 'summary.json');
        expect(fs.existsSync(summaryPath)).toBe(true);
        const raw = fs.readFileSync(summaryPath, 'utf8');
        const summary = JSON.parse(raw);

        expect(Object.keys(summary).sort()).toEqual(
          ['arch', 'emulator', 'exitCode', 'flows', 'platform', 'ranFlows', 'timestamp', 'versions'].sort()
        );
        expect(Object.keys(summary.emulator).sort()).toEqual(
          ['abi', 'apiLevel', 'avd', 'reusedExistingEmulator', 'serial'].sort()
        );
        expect(summary).toMatchObject({
          timestamp,
          emulator: { avd: 'breadsheet-e2e', abi: 'arm64-v8a', apiLevel: '35', reusedExistingEmulator: false },
          exitCode: 1,
          ranFlows: false,
        });
        // Never a credential, a token, or the fake EXPO_PUBLIC_* values set above.
        expect(raw).not.toMatch(/EXPO_PUBLIC/);
        expect(raw).not.toMatch(/totally-fake-project/);
        expect(raw).not.toMatch(/FAKE_SECRET_VALUE/);
      } finally {
        fs.rmSync(path.dirname(roots.outputRoot), { recursive: true, force: true });
        if (savedUrl === undefined) delete process.env.EXPO_PUBLIC_SUPABASE_URL; else process.env.EXPO_PUBLIC_SUPABASE_URL = savedUrl;
        if (savedKey === undefined) delete process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY; else process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY = savedKey;
      }
    });

    test('only copies screenshots from a Maestro run directory created at/after this run started', () => {
      const roots = fakeQaRoots();
      const timestamp = `test-${Date.now()}`;
      fs.mkdirSync(roots.maestroTestsRoot, { recursive: true });

      // A STALE run directory, from "last time" — must never be credited to this run. mtimes
      // are set explicitly (not left to filesystem-creation-time) because some filesystems
      // truncate mtime to whole seconds, which can put an actually-later directory's truncated
      // mtime below a same-second marker — a flake, not a real race.
      const staleDir = path.join(roots.maestroTestsRoot, '2020-01-01_000000');
      fs.mkdirSync(staleDir, { recursive: true });
      fs.writeFileSync(path.join(staleDir, 'stale.png'), 'stale');
      const marker = Date.now();
      fs.utimesSync(staleDir, new Date(marker - 60_000), new Date(marker - 60_000));
      try {
        runner.collectQaOutput({
          timestamp,
          maestroPath: null,
          javaPath: null,
          serial: null,
          avdLabel: 'breadsheet-e2e',
          targetAbi: 'arm64-v8a',
          exitCode: 1,
          reusedExistingEmulator: false,
          ranFlows: true,
          maestroRunNotBefore: marker,
          ...roots,
        });
        const screenshotsDir = path.join(roots.outputRoot, timestamp, 'screenshots');
        expect(fs.existsSync(screenshotsDir)).toBe(false);

        // A FRESH run directory, created after the marker — THIS is the one that should be
        // picked up.
        const freshDir = path.join(roots.maestroTestsRoot, '2030-01-01_000000');
        fs.mkdirSync(freshDir, { recursive: true });
        fs.writeFileSync(path.join(freshDir, 'fresh.png'), 'fresh');
        fs.utimesSync(freshDir, new Date(marker + 60_000), new Date(marker + 60_000));
        const timestamp2 = `${timestamp}-2`;
        runner.collectQaOutput({
          timestamp: timestamp2,
          maestroPath: null,
          javaPath: null,
          serial: null,
          avdLabel: 'breadsheet-e2e',
          targetAbi: 'arm64-v8a',
          exitCode: 0,
          reusedExistingEmulator: false,
          ranFlows: true,
          maestroRunNotBefore: marker,
          ...roots,
        });
        expect(fs.existsSync(path.join(roots.outputRoot, timestamp2, 'screenshots', 'fresh.png'))).toBe(true);
        expect(fs.existsSync(path.join(roots.outputRoot, timestamp2, 'screenshots', 'stale.png'))).toBe(false);
      } finally {
        fs.rmSync(path.dirname(roots.outputRoot), { recursive: true, force: true });
      }
    });

    test('ranFlows: false never copies screenshots at all — nothing this run produced', () => {
      const roots = fakeQaRoots();
      const timestamp = `test-${Date.now()}`;
      fs.mkdirSync(roots.maestroTestsRoot, { recursive: true });
      const dir = path.join(roots.maestroTestsRoot, '2030-01-01_000000');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'shot.png'), 'x');
      try {
        runner.collectQaOutput({
          timestamp,
          maestroPath: null,
          javaPath: null,
          serial: null,
          avdLabel: 'breadsheet-e2e',
          targetAbi: 'arm64-v8a',
          exitCode: 1,
          reusedExistingEmulator: false,
          ranFlows: false,
          maestroRunNotBefore: null,
          ...roots,
        });
        expect(fs.existsSync(path.join(roots.outputRoot, timestamp, 'screenshots'))).toBe(false);
      } finally {
        fs.rmSync(path.dirname(roots.outputRoot), { recursive: true, force: true });
      }
    });

    test('a pre-existing (stale) JUnit report is deleted before Maestro runs — structural', () => {
      // Item: a crashed run must never report yesterday's passes. The delete happens in
      // main(), right before invoking Maestro, not in collectQaOutput (which only reads
      // whatever report exists afterwards).
      const code = codeOnly(RUNNER_SRC);
      const rm = code.indexOf('fs.rmSync(JUNIT_REPORT_PATH');
      const invoke = code.indexOf("'test', flowTarget, '--format', 'junit'");
      expect(rm).toBeGreaterThan(-1);
      expect(invoke).toBeGreaterThan(rm);
    });

    test('maestro is invoked with the JUnit report flags', () => {
      expect(RUNNER_SRC).toMatch(
        /\['test', flowTarget, '--format', 'junit', '--output', JUNIT_REPORT_PATH\]/
      );
    });

    test('logs are truncated per run, not appended', () => {
      expect(RUNNER_SRC).toMatch(/fs\.openSync\(path\.join\(ARTIFACTS_DIR, name\), 'w'\)/);
      expect(RUNNER_SRC).toMatch(/function resetArtifactLogs\(/);
      expect(RUNNER_SRC).toMatch(/resetArtifactLogs\(\);/);
    });

    test('resetArtifactLogs actually empties a log left over from a previous run', () => {
      fs.mkdirSync(runner.ARTIFACTS_DIR, { recursive: true });
      const stale = path.join(runner.ARTIFACTS_DIR, 'emulator.log');
      fs.writeFileSync(stale, 'yesterday\'s boot log\n'.repeat(50));
      try {
        runner.resetArtifactLogs();
        expect(fs.readFileSync(stale, 'utf8')).toBe('');
      } finally {
        fs.rmSync(stale, { force: true });
      }
    });

    test('apiLevel is probed before teardown (structural): finishOnce reads it, then tears down', () => {
      const code = codeOnly(RUNNER_SRC);
      const fn = code.slice(code.indexOf('function finishOnce('), code.indexOf('function onSignal('));
      const probe = fn.indexOf('probeApiLevel(sdk, serial)');
      const teardownCall = fn.indexOf('teardown(sdk, serial');
      expect(probe).toBeGreaterThan(-1);
      expect(teardownCall).toBeGreaterThan(probe);
    });

    test('SIGINT/SIGTERM run teardown+qa-output exactly once and exit 130/143', () => {
      expect(RUNNER_SRC).toMatch(/process\.on\('SIGINT', onSignal\('SIGINT', 130\)\)/);
      expect(RUNNER_SRC).toMatch(/process\.on\('SIGTERM', onSignal\('SIGTERM', 143\)\)/);
      expect(RUNNER_SRC).toMatch(/let didFinish = false;/);
      expect(RUNNER_SRC).toMatch(/if \(didFinish\) return;\s*\n\s*didFinish = true;/);
    });

    test('the emulator boot wait does not use a blocking sleep, so a signal handler can still run mid-wait', () => {
      // `Atomics.wait` (sleepSync) blocks the whole JS thread, including signal delivery to
      // `process.on('SIGINT'/'SIGTERM', ...)` — a poll loop built on it makes Ctrl-C a no-op for
      // up to BOOT_TIMEOUT_MS (5-10 minutes) while waiting for the emulator to attach/boot.
      const code = codeOnly(RUNNER_SRC);
      expect(code).toMatch(/async function waitForBoot\(/);
      const fnBody = code.slice(
        code.indexOf('async function waitForBoot('),
        code.indexOf('function listBootedEmulatorSerials(sdk)')
      );
      expect(fnBody).not.toMatch(/sleepSync\(/);
      expect(fnBody).toMatch(/await sleep\(5000\);/);
      // And every call site actually awaits it — assigning a Promise to `serial` instead would
      // silently break every downstream adb/install call.
      const calls = RUNNER_SRC.match(/serial = (await )?waitForBoot\(/g) || [];
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.every((c) => c.includes('await'))).toBe(true);
    });

    test('waitForMetro also uses the non-blocking sleep, not sleepSync', () => {
      const code = codeOnly(RUNNER_SRC);
      const fnBody = code.slice(
        code.indexOf('async function waitForMetro('),
        code.indexOf('const QA_OUTPUT_ROOT = path.join(REPO_ROOT')
      );
      expect(fnBody).not.toMatch(/sleepSync\(/);
      expect(fnBody).toMatch(/await sleep\(3000\);/);
    });
  });

  describe('clear, non-destructive signature-mismatch install errors', () => {
    function fakeAdbInstallFailure(output) {
      const sdk = fs.mkdtempSync(path.join(os.tmpdir(), 'install-sdk-'));
      fs.mkdirSync(path.join(sdk, 'platform-tools'), { recursive: true });
      const bin = path.join(sdk, 'platform-tools', 'adb');
      fs.writeFileSync(bin, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(output)});\nprocess.exit(0);\n`);
      fs.chmodSync(bin, 0o755);
      return sdk;
    }

    test('a signature mismatch (e.g. an EAS preview build already installed) gets a clear, specific message', () => {
      const sdk = fakeAdbInstallFailure(
        'Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: Existing package signatures do not match newer version; ignoring!]\n'
      );
      const apk = fs.mkdtempSync(path.join(os.tmpdir(), 'apk-')) + '/app-debug.apk';
      fs.writeFileSync(apk, 'x');
      let thrown = null;
      try {
        runner.installDebugApk(sdk, 'emulator-5554', apk);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(runner.RunnerError);
      expect(thrown.message).toMatch(/different certificate/);
      expect(thrown.message).toMatch(/uninstall/);
      expect(thrown.message).toMatch(new RegExp('adb -s emulator-5554 uninstall'));
    });

    test('this script never runs adb uninstall itself', () => {
      expect(codeOnly(RUNNER_SRC)).not.toMatch(/'uninstall'/);
    });

    test('a plain install failure keeps the original generic message', () => {
      const sdk = fakeAdbInstallFailure('Failure [INSTALL_FAILED_INSUFFICIENT_STORAGE]\n');
      const apk = fs.mkdtempSync(path.join(os.tmpdir(), 'apk2-')) + '/app-debug.apk';
      fs.writeFileSync(apk, 'x');
      expect(() => runner.installDebugApk(sdk, 'emulator-5554', apk)).toThrow(
        /adb install of the debug APK failed/
      );
    });
  });

});
