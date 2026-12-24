// Copies the app's EXPO_PUBLIC_* settings from the environment into one eas.json build profile.
// Usage: node eas-build-env.mjs <eas.json> <profile>. Used by .github/workflows/build-apk.yml.
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const URLS = ['EXPO_PUBLIC_API_URL', 'EXPO_PUBLIC_SUPABASE_URL'];
const REQUIRED = [...URLS, 'EXPO_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY'];

/** Returns a copy of `config` whose `profile` carries the settings. Throws if one is unusable. */
export function withBuildEnv(config, profile, env) {
  if (!config.build?.[profile]) throw new Error(`eas.json has no build profile "${profile}"`);
  const missing = REQUIRED.filter((name) => !env[name]?.trim());
  if (missing.length) throw new Error(`Repo variables not set: ${missing.join(', ')}`);
  // Release builds block plain http, so an http URL would only fail later, on the phone.
  const insecure = URLS.filter((name) => !env[name].trim().startsWith('https://'));
  if (insecure.length) throw new Error(`Must start with https://: ${insecure.join(', ')}`);

  const settings = Object.fromEntries(REQUIRED.map((name) => [name, env[name].trim()]));
  settings.EXPO_PUBLIC_AUTH_REDIRECT_URL = `${settings.EXPO_PUBLIC_API_URL.replace(/\/+$/, '')}/auth/callback`;
  return {
    ...config,
    build: {
      ...config.build,
      [profile]: {
        ...config.build[profile],
        env: { ...config.build[profile].env, ...settings },
      },
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [file, profile] = process.argv.slice(2);
  try {
    const config = withBuildEnv(JSON.parse(readFileSync(file, 'utf8')), profile, process.env);
    writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
    console.log(`Added ${Object.keys(config.build[profile].env).join(', ')} to "${profile}"`);
  } catch (err) {
    console.error(`::error::${err.message}`);
    process.exit(1);
  }
}
