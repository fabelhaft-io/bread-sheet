import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { withBuildEnv } from './eas-build-env.mjs';

const easJson = JSON.parse(
  readFileSync(new URL('../../bread-sheet-app/eas.json', import.meta.url), 'utf8'),
);
const env = {
  EXPO_PUBLIC_API_URL: 'https://api.example.com/',
  EXPO_PUBLIC_SUPABASE_URL: 'https://project.example.com',
  EXPO_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY: 'example-key',
};

test('adds the settings to the preview profile and leaves everything else alone', () => {
  const result = withBuildEnv(easJson, 'preview', env);
  assert.deepEqual(result.build.preview.env, {
    ...env,
    EXPO_PUBLIC_AUTH_REDIRECT_URL: 'https://api.example.com/auth/callback',
  });
  assert.equal(result.build.preview.distribution, easJson.build.preview.distribution);
  assert.deepEqual(result.build.production, easJson.build.production);
  assert.equal(easJson.build.preview.env, undefined);
});

for (const name of Object.keys(env)) {
  test(`refuses to build without ${name}`, () => {
    assert.throws(() => withBuildEnv(easJson, 'preview', { ...env, [name]: ' ' }), new RegExp(name));
  });
}

test('refuses an http URL and an unknown profile', () => {
  assert.throws(
    () => withBuildEnv(easJson, 'preview', { ...env, EXPO_PUBLIC_API_URL: 'http://10.0.2.2:3000' }),
    /https/,
  );
  assert.throws(() => withBuildEnv(easJson, 'nope', env), /no build profile/);
});
