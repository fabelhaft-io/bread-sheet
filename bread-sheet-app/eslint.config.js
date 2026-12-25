// https://docs.expo.dev/guides/using-eslint/
const { defineConfig } = require('eslint/config');
const expoConfig = require('eslint-config-expo/flat');

const nodeGlobals = {
  Buffer: 'readonly',
  __dirname: 'readonly',
  console: 'readonly',
  module: 'writable',
  process: 'readonly',
  require: 'readonly',
};

const jestGlobals = {
  afterAll: 'readonly',
  afterEach: 'readonly',
  beforeAll: 'readonly',
  beforeEach: 'readonly',
  describe: 'readonly',
  expect: 'readonly',
  it: 'readonly',
  jest: 'readonly',
  test: 'readonly',
};

module.exports = defineConfig([
  expoConfig,
  {
    ignores: ['dist/*'],
  },
  {
    // scripts/ is plain CommonJS Node tooling (the Maestro runner, TICKET-P9-003), not app
    // code — the Expo preset assumes React Native/browser globals, so without this every
    // `require` and `__dirname` in an 800-line runner reads as an undefined variable and the
    // whole directory goes unlinted. `npm run lint` covers it via the second eslint pass.
    // plugins/ (TICKET-P9-017) is the same situation — a config plugin runs under plain Node
    // at `expo prebuild`/config-resolution time, not inside the RN app bundle.
    files: ['scripts/**/*.js', 'plugins/**/*.js'],
    languageOptions: {
      sourceType: 'commonjs',
      globals: { ...nodeGlobals, ...jestGlobals },
    },
  },
]);
