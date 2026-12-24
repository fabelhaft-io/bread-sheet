# BreadSheet - Social Food Rating App

**BreadSheet** is a cross-platform mobile application built with Expo and React Native that allows users to rate food products, scan barcodes to retrieve details, and share their culinary discoveries within private groups.

## Contents

- [Key Features](#key-features)
- [Tech Stack](#-tech-stack)
- [Getting Started](#-getting-started)
- [Optional / Advanced Setup](#optional--advanced-setup)
- [Troubleshooting](#troubleshooting)

## Key Features

* **Rate by Taste:** Simple, intuitive interface to rate food based on taste (0–10, 0.5-step precision).
* **Scan & Discover:** Integrated barcode scanner (EAN/UPC) to instantly find products or fetch metadata via Open Food Facts.
* **Add Products:** Crowdsource the database with a camera-assisted flow — capture the product and nutritional label, let on-device OCR pre-fill the details, then submit for peer review.
* **Social Groups:** Create groups (e.g., "Office Snacks", "Family Dinners") to share ratings and recommendations specifically with them.
* **History:** Keep a personal log of everything you've tasted.

## 🛠 Tech Stack

### Frontend (Mobile)

* **Framework:** [Expo](https://expo.dev/) (React Native)
* **Navigation:** React Navigation (Stack & Tabs)
* **State Management:** React Context (session, recently viewed products)
* **Scanning:** `expo-camera`

### Backend (API)

* **Runtime:** Node.js
* **Framework:** Express.js
* **Database:** PostgreSQL
* **ORM:** Prisma
* **Authentication:** Supabase Auth
* **External Data:** Open Food Facts API
* **Infrastructure:** AWS ECS Fargate (dev) behind an API Gateway HTTP API (VPC Link → Cloud Map, no load balancer), AWS RDS, S3, SSM, Terraform, GitHub-Actions push-CD, Google Vision and Gemini (keyless via Workload Identity Federation)
* **Local Dev:** Docker Compose / Podman, LocalStack (for AWS service emulation)

## 🚀 Getting Started

> **Platform:** these instructions target **Linux with Podman** (the primary development setup). The command blocks use `docker compose`; on Podman, substitute `podman compose` — everything else is identical. macOS works the same way with Docker Desktop. For Windows, see [`docs/architecture/infrastructure.md`](docs/architecture/infrastructure.md) § Local Development.

### Prerequisites

* **Node.js v24** with npm
* **Podman** (or Docker) with the Compose plugin
* **Podman only:** enable the user socket once — LocalStack needs it to run the image-resizer Lambda:
    ```sh
    systemctl --user enable --now podman.socket
    ```
* A free [Supabase](https://supabase.com) project (for auth)
* For the mobile app: the **Expo Go** app on a physical device, or an emulator
* *Only for the web E2E suite (`npm run test:e2e`):* **`jq`**, plus the Podman (or Docker) daemon
  above, which runs a local Supabase stack. The specs don't use the hosted project; the Supabase
  CLI comes via `npx`. See [Web E2E](#web-e2e-playwright)
* *Only for the native E2E suite (`npm run test:maestro`):* a **JDK 17–21**, an **Android SDK**,
  and the [Maestro](https://maestro.mobile.dev) CLI — see [Native E2E](#native-e2e-camera--barcode-scan).
  Works on Linux and on Apple Silicon (macOS/arm64) via Android Studio.

### 1. Clone the repository

```sh
git clone <repo-url> && cd bread-sheet
```

### 2. Install dependencies

```sh
# Frontend
cd bread-sheet-app && npm install && cd ..

# Backend
cd server && npm install && cd ..
```

For the full **Add Product** flow (camera capture, on-device OCR, image processing) you also need native modules:
```sh
cd bread-sheet-app
npx expo install expo-image-picker expo-image-manipulator
npm install @react-native-ml-kit/text-recognition
cd ..
```
These are loaded via guarded `require()` in `features/products/`, so tests and the sign-up/sign-in flows work without them — but the capture/OCR/processing steps won't run until they're installed and the native client is rebuilt (Expo Go is not sufficient; use a dev build).

`@react-native-async-storage/async-storage` is a regular dependency (installed by `npm install` above) and is **not** optional: it backs Supabase session persistence, so without a native rebuild after adding it, users are signed out on every cold start.

### 3. Configure environment variables

Two things need setting up before the placeholders below will work:

* **Supabase project** — create one, then copy its **Project URL** and **anon/public key** from **Project Settings → API**, and enable **anonymous sign-in** for the project.
* **LocalStack auth token** — grab one from your [LocalStack account](https://app.localstack.cloud/) (needed to run Lambda emulation for local image processing).

Each package ships an `.env.example` with the rest of the variables explained inline — copy and fill in the placeholders:

```sh
cp server/.env.example server/.env
cp bread-sheet-app/.env.example bread-sheet-app/.env
cp .env.example .env          # root — LocalStack token + ADC mount path
```

### 4. Start the backend stack

From the project root:

```sh
# Build the image-resizer Lambda bundle (LocalStack deploys it on startup)
cd server/lambda/imageResizer && npm install && npm run build && cd ../../..

# Podman only: pre-pull the Lambda runtime image once, so LocalStack doesn't
# stall trying to pull it through the compat socket (see Troubleshooting).
podman pull public.ecr.aws/lambda/nodejs:24

# Start PostgreSQL + LocalStack in the background
podman compose up -d

# Initialize the database (apply migrations)
cd server && npm run db:deploy && cd ..
```

The LocalStack init hook (`scripts/localstack-init.sh`) provisions the S3 bucket, the image-resizer Lambda, and the S3→Lambda trigger automatically on startup. Verify it ran:

```sh
podman compose logs localstack | grep '\[init\]'
```

You should see lines for the bucket, Lambda, and trigger. If something is missing, see [Troubleshooting](#troubleshooting).

### 5. Run the server and app

Run the **server** on the host (recommended — fastest hot-reload, and ADC credentials are discovered automatically):

```sh
cd server && npm run dev          # http://localhost:3000
```

> Alternatively, run the server in a container with `docker compose --profile app-dev up -d --build`. This bind-mounts your host ADC file for Gemini/Vision — see [Live Google Vision / Gemini](#live-google-vision--gemini-and-running-on-windows) below.

Run the **app**:

```sh
cd bread-sheet-app && npx expo start
```

Scan the QR code with Expo Go (or press `a`/`i` for an emulator).

#### Server tests

```sh
cd server && npm test      # unit + mocked-DB integration tests — no database needed
```

A second suite runs the same acceptance criteria against a **real** Postgres (`pg_trgm` typo
tolerance, the two hand-written partial unique indexes, migration drift) — see
[`docs/architecture/backend.md`](docs/architecture/backend.md#real-database-integration-tests-ticket-p9-011):

```sh
TEST_DATABASE_URL="postgresql://ci:ci@localhost:5433/ci" npm run test:db
```

Point it at a disposable Postgres 18 instance only — the command fails loudly if the variable is
missing or doesn't look disposable, and `npm test` never needs a database even if the variable is
set in your shell.

#### Web E2E (Playwright)

The Playwright specs drive Expo web and sign in as a guest, so they need a Supabase auth server
with anonymous sign-ins on. They run against a **local** Supabase stack started from
`supabase/config.toml`, not the hosted project. CI's `e2e` job (`.github/workflows/test.yml`)
does the same, so a local run reproduces CI. Only Postgres, GoTrue (auth) and the Kong gateway
are needed; the `--exclude` list below turns off everything else, and `config.toml` disables
realtime and storage outright (excluding them alone still runs their schema migrations).

```sh
# From the repo root. Podman: point the CLI at the user socket first (bash/zsh shown; fish: set -gx).
export DOCKER_HOST=unix://$XDG_RUNTIME_DIR/podman/podman.sock

npx supabase@2.122.0 start --exclude realtime,storage-api,imgproxy,mailpit,postgrest,postgres-meta,studio,edge-runtime,logflare,vector,supavisor

cd bread-sheet-app
npx playwright install chromium   # one-time
EXPO_PUBLIC_SUPABASE_URL=$(npx supabase@2.122.0 status -o json | jq -r .API_URL) \
EXPO_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY=$(npx supabase@2.122.0 status -o json | jq -r .PUBLISHABLE_KEY) \
  npm run test:e2e

npx supabase@2.122.0 stop --no-backup   # when done; drops the throwaway auth users
```

* The CLI version matches CI's pin. The `--exclude` names belong to that version (check
  `supabase start --help`), so update both if you bump it.
* Exported `EXPO_PUBLIC_*` values take precedence over `bread-sheet-app/.env`, so there is no
  need to edit that file. Expo inlines them when the web server starts, so they have to be set
  on the command that launches Playwright, as above.
* **Stop any running `npx expo start` first.** Outside CI, Playwright reuses whatever is already
  listening on `:8081`. A dev server started against the hosted project would run the specs
  against that project.

See [Agentic Dev Team](#agentic-dev-team) for how the reviewer role uses this suite.

#### Native E2E (camera & barcode scan)

Playwright drives Expo web, which has no camera — the scan flows are covered instead by
[Maestro](https://maestro.mobile.dev) against a debug build on a headless Android emulator:

```sh
cd bread-sheet-app
curl -Ls "https://get.maestro.mobile.dev" | bash   # one-time, installs to ~/.maestro
MAESTRO_PREREQS_ONLY=1 npm run test:maestro        # one-second machine check
npm run test:maestro
```

`test:maestro` is self-provisioning: it resolves the Android SDK and JDK, reuses or creates an
AVD, boots the emulator headless, builds and installs the debug APK, starts Metro, runs the flows
in `e2e/maestro/`, and tears everything down. Each missing prerequisite exits with an actionable
message instead of a confusing downstream crash — which is what `MAESTRO_PREREQS_ONLY=1` reports
in a second rather than mid-build. The run takes over `:8081` for its own Metro, including on a
reused emulator — if you already have a dev Metro of your own running there, set
`MAESTRO_METRO_PORT=<other port>` to avoid the clash.

Beyond the Playwright suite's requirements you need a **JDK between 17 and 21** (newer JDKs
break the Android Gradle Plugin's build — the runner rejects them up front with the reason)
and an **Android SDK** with `emulator/` and `platform-tools/`, found via `ANDROID_HOME` or a
standard location such as `~/Android/Sdk`. `cmdline-tools` is needed only to *create* an AVD; an
existing one is discovered without it. The flows sign in as a guest and look up a product, so
they need Supabase config. Prefer exporting it in your shell — nothing is then written into the
working tree:

```sh
export EXPO_PUBLIC_SUPABASE_URL=https://<project>.supabase.co
export EXPO_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY=<publishable-key>
```

The runner also accepts `bread-sheet-app/.env` (what `npx expo start` reads) if you'd rather
keep a file. Export both variables or neither — half-set is rejected outright, because it would
otherwise mix with the file and fail much later inside a flow. Unlike the Playwright suite, these
flows run against a hosted Supabase project and the deployed dev API (CI's Maestro job uses the
`EXPO_PUBLIC_*` repo variables), because the product lookup needs a reachable backend. A
dedicated throwaway project is the sensible choice. **Budget 10–40 minutes for the first run:** the initial `expo prebuild` +
Gradle build downloads the Android toolchain. Later runs are far quicker.

**A local backend instead of the dev API** should work with the debug build this runner makes, but
hasn't been run yet. From the emulator, the host machine is `10.0.2.2`, so export
`EXPO_PUBLIC_API_URL=http://10.0.2.2:3000` and the local Supabase stack's URL as
`http://10.0.2.2:54321`, with its publishable key. The server has to verify tokens against that same
stack (`SUPABASE_URL`). Plain HTTP is allowed because Expo's template sets
`android:usesCleartextTraffic="true"` in its **debug** manifests only. A release build (the EAS
`preview` APK) blocks it and needs HTTPS.

**On Apple Silicon (macOS, arm64):** the same two commands work. The runner follows the host
architecture on its own — it looks for and installs **arm64-v8a** system images (not x86_64),
finds the Android SDK at Android Studio's macOS default (`~/Library/Android/sdk`), and probes
macOS's own JDK locations (`/usr/libexec/java_home`, `/Library/Java/JavaVirtualMachines`,
Homebrew's `openjdk` formulae, and Android Studio's bundled JBR) in addition to `JAVA_HOME`/`PATH`.

**If you already have an AVD booted** (the normal way to have one open on a Mac — start it by hand
from Android Studio first), the runner finds and reuses it instead of booting a second one, and
will not be the one to shut it down when the run ends, pass or fail — only an emulator this script
itself started gets torn down. This is accepted the same way for **a Play Store–enabled AVD**
(Android Studio's default image recommendation) as for a `google_apis`-only one the runner would
have created itself; the two differ in ways the runner neither needs nor controls on a reused
device — notably the Play Store image's own on-screen keyboard/IME behaviour (the reason the
runner excludes Play Store images when it has to *create* an AVD itself), which can affect how
the flows' text-input steps render, though not whether they pass. What **does** happen to a reused
emulator, every run: the debug APK gets installed (`adb install -r`) and **BreadSheet's own app
data gets cleared** (`adb shell pm clear <package>`) so each run starts from a logged-out, empty
state — nothing else on the device is touched, and the emulator itself is left exactly as you
started it. If that emulator already has an **EAS `preview` or production build** of BreadSheet
installed, the install fails outright — a preview/production build is signed with a different
keystore than this runner's debug build, and Android refuses to install over a package signed with
a different certificate. The runner surfaces this as a specific, actionable error (not the generic
"install failed") telling you to run `adb -s <serial> uninstall <package>` yourself; it **never**
uninstalls anything on your behalf.

More than one emulator already running is refused rather than guessed at — the runner lists the
serials and asks you to either stop the others or set `MAESTRO_SERIAL=emulator-NNNN` to pick one.
`MAESTRO_AVD=<name>` opts out of reuse entirely and boots/creates that specific AVD instead — if
one by that name is *already* running, this fails immediately with a hint (rather than waiting out
the full boot timeout only to collide with it). Install Maestro the same way (`curl -Ls
"https://get.maestro.mobile.dev" | bash`) — it adds `~/.maestro/bin` to your shell's `PATH` the
same as on Linux.

> **Unverified:** the Apple Silicon path above (arm64-v8a image selection, macOS JDK discovery,
> the `-gpu auto` boot flag — expected to enable host GPU acceleration on macOS the way
> `swiftshader_indirect`'s software rendering is the safe default everywhere else, though this has
> not been confirmed against a real emulator window) was written and unit-tested (`npm test` —
> `scripts/test-maestro-wiring.test.js`, which fakes the filesystem/`adb`/platform rather than
> needing a real Mac) on a Linux machine with no Android SDK available. Emulator reuse, the
> SIGINT/SIGTERM teardown path, and the fixes above have additionally been exercised end-to-end
> against a fake Android SDK/adb/Maestro harness (reuse, a fresh own-boot, a mid-run SIGINT, and a
> simulated-`darwin`/`arm64` process) — but none of that stands in for a real Android Studio
> install on real Apple Silicon hardware. To verify on the Mac itself:
> ```sh
> # One-time setup
> # 1. Install Android Studio, open its SDK Manager once (installs an arm64-v8a system image +
> #    emulator + platform-tools under ~/Library/Android/sdk), and create/start an AVD from it.
> curl -Ls "https://get.maestro.mobile.dev" | bash
> export EXPO_PUBLIC_SUPABASE_URL=https://<project>.supabase.co
> export EXPO_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY=<publishable-key>
> export EXPO_PUBLIC_API_URL=<hosted dev API URL>   # or a local backend — see above
>
> cd bread-sheet-app
> MAESTRO_PREREQS_ONLY=1 npm run test:maestro   # should resolve SDK/JDK/Maestro/AVD in ~1s
> npm run test:maestro                          # with the AVD already booted from Android Studio
> ```
> Confirm: (a) it reuses the already-running emulator rather than booting a second one, and does
> not shut it down afterwards; (b) `java -version` resolution picks a 17–21 JDK even if your
> Android Studio JBR or Homebrew default is newer; (c) `qa-output/<timestamp>/` appears at the
> repo root afterwards with screenshots, `maestro-report.xml`, `logs/`, and `summary.json`
> whether the run passed or failed; (d) Ctrl-C mid-run leaves the (reused) emulator running and
> still writes `qa-output/`, exiting the process with code 130.

Every run — pass or fail — leaves a record at **`qa-output/<timestamp>/`** at the repo root
(git-ignored): Maestro's own screenshots/view hierarchies, its JUnit report
(`maestro-report.xml`), this runner's `logs/emulator.log` + `logs/metro.log`, and a
`summary.json` (tool versions, host platform/arch, the AVD/ABI/API level the flows ran against,
and per-flow pass/fail). Only **`summary.json`** is built field-by-field from an explicit
allowlist and is guaranteed free of env values or keys, however the run went — the copied
`logs/` and `maestro-report.xml` are raw tool output, unscrubbed, so don't paste those into a
public bug report without checking them first.

See [`docs/architecture/frontend.md`](docs/architecture/frontend.md) for how the suite is built
and the full set of `MAESTRO_*` overrides.

## Optional / Advanced Setup

### Agentic Dev Team

`FEATURES.md` tickets are implemented by a small team of coding agents (frontend / backend /
reviewer) rather than by hand — `/dev-team <TICKET-ID>` (Claude Code) or `npm run dev-team --
<TICKET-ID>` (standalone Mastra harness, `agent-team/`). See
[`agent-team/README.md`](agent-team/README.md) for the Mastra harness's setup and running
instructions, and [`docs/architecture/agent-dev-team.md`](docs/architecture/agent-dev-team.md)
for the full shared contract and architecture.

### Building an Android APK

An installable `.apk` is built via EAS Build (`.github/workflows/build-apk.yml`, manually triggered)
because the app ships native modules that don't run in plain Expo Go. One-time setup required before
it can run. See [`docs/architecture/infrastructure.md`](docs/architecture/infrastructure.md) §
Mobile App Build (Android APK).

### Live Google Vision / Gemini, and running on Windows

By default `VISION_MODE=mock` and `PLAUSIBILITY_MODE=mock` return fixture data, so nothing below is
needed to just run the app. For switching to the real Vision/Gemini APIs locally (ADC setup, IAM
roles, the two Gemini auth options, and mounting ADC into the `app-dev` container), production
credentials via Workload Identity Federation, and Windows-specific setup steps, see
[`docs/architecture/infrastructure.md`](docs/architecture/infrastructure.md) § Local Development.

### Deploy to AWS (dev environment)

Deploys to the dev **ECS Fargate** environment are automatic on merge to `main` — nothing to run
locally. See [`docs/architecture/infrastructure.md`](docs/architecture/infrastructure.md) §
Deployment Pipeline.

## Troubleshooting

**A port isn't reachable from your phone or another device (firewall).** This applies to *any* port the device must reach — the Expo/Metro bundler (**8081**), the API server (**3000**), and the LocalStack asset host in `ASSET_BASE_URL` (**4566**). On Linux a firewall (ufw/firewalld) blocks incoming connections by default. For each affected port:

1. Confirm the service listens on all interfaces, not just localhost — `ss -tlnp | grep <port>` should show `*:<port>` or `0.0.0.0:<port>`. A `127.0.0.1:<port>` bind is only reachable from the PC itself.
2. Allow the port for your LAN, e.g. with ufw (substitute the port):
    ```sh
    sudo ufw allow from 192.168.0.0/16 to any port 3000 proto tcp
    ```

Also ensure the device and PC are on the same network, and that `EXPO_PUBLIC_API_URL` / `ASSET_BASE_URL` use the PC's LAN IP (not `localhost`). As a firewall-free fallback for the bundler, `npx expo start --tunnel` routes through ngrok.

**LocalStack init hook fails with `PermissionError: [Errno 13] Permission denied`.** LocalStack *executes* the mounted init script, so it must be executable (Podman passes the missing exec bit through faithfully). The bucket, Lambda, and trigger are then never created. Fix once:
```sh
chmod +x scripts/localstack-init.sh
docker compose restart localstack
```

**The init hook hangs for ~5 minutes, then fails at the Lambda step (Podman).** Symptom: the script creates the bucket but the Lambda stays `Pending`, the `lambda wait function-active-v2` waiter times out, and the hook exits 255. Cause: to activate a Lambda, LocalStack pulls the runtime image (`public.ecr.aws/lambda/nodejs:24`) through Podman's Docker-compatible socket, whose `/images/create` pull endpoint can stall indefinitely — even though the Podman CLI pulls the same image fine. Pre-pull it with the Podman CLI so LocalStack finds it cached:
```sh
podman pull public.ecr.aws/lambda/nodejs:24
docker compose restart localstack
```
This is a one-time step (it's also in [Start the backend stack](#4-start-the-backend-stack)). The image stays cached until you prune Podman images or `LAMBDA_RUNTIME` in `scripts/localstack-init.sh` bumps to a newer version.

**Image uploads work but images are never resized (no `processed/` objects).** The init hook logged `WARNING: ... index.js not found` because the Lambda bundle wasn't built before `docker compose up`, so the Lambda was skipped. Build it, then redeploy:
```sh
cd server/lambda/imageResizer && npm run build && cd ../../..
docker compose restart localstack
```
The same two commands redeploy the Lambda whenever you change its code.

**Server crashes at startup with `Missing required environment variable: ...`.** Config is validated fail-fast (no silent defaults). Set the named variable in `server/.env` — see the comments in `server/.env.example` for what it expects — and restart. If running in a container, recreate it so the new `.env` is read: `docker compose --profile app-dev up -d server`.