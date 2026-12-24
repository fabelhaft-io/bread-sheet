import { describe, test, expect } from 'vitest';
import {
  DB_ACTIVE_ENV_VAR,
  DB_TEST_ENV_VAR,
  assertLooksDisposable,
  hasIntegrationDbEnv,
} from './dbTestEnv.js';

/**
 * TICKET-P9-011 — plain unit tests for `assertLooksDisposable` /
 * `hasIntegrationDbEnv`, the guard in front of a suite that runs
 * `DROP SCHEMA public CASCADE`. No database needed, so these run under
 * ordinary `npm test`.
 */
describe('assertLooksDisposable', () => {
  const PASSWORD = 'sUp3rSecretPassw0rd';

  function ok(host: string, db: string) {
    expect(() => assertLooksDisposable(`postgresql://ci:${PASSWORD}@${host}/${db}`)).not.toThrow();
  }

  function blocked(host: string, db: string) {
    expect(() => assertLooksDisposable(`postgresql://ci:${PASSWORD}@${host}/${db}`)).toThrow();
  }

  describe('database name — last word must be disposable-looking', () => {
    test('passes: exact word, or a trailing word after _/-', () => {
      for (const db of ['ci', 'test', 'disposable', 'throwaway', 'ephemeral', 'scratch']) {
        ok('localhost', db);
      }
      ok('localhost', 'breadsheet_test');
      ok('localhost', 'breadsheet-test');
      ok('localhost', 'foo_ci');
    });

    test('fails: the word only appears as a prefix, infix, or substring, not the last word', () => {
      blocked('localhost', 'breadsheet_ci_prod'); // ci is a middle word, not the last
      blocked('localhost', 'test_prod'); // last word is prod
      blocked('localhost', 'contest'); // "test" is a substring, not a separated word
      blocked('localhost', 'latest'); // same
      blocked('localhost', 'breadsheet'); // no disposable word at all
    });

    test('fails: no database name', () => {
      blocked('localhost', '');
    });
  });

  describe('host — must be exactly a loopback literal', () => {
    test('passes: localhost, 127.0.0.1, ::1', () => {
      ok('localhost', 'ci');
      ok('127.0.0.1', 'ci');
      ok('[::1]', 'ci');
      ok('LOCALHOST', 'ci'); // case-insensitive
    });

    test('fails: a real/reachable host, including a loopback-prefixed decoy', () => {
      blocked('evil.example.com', 'ci');
      blocked('localhost.evil.com', 'ci');
      blocked('db.internal', 'ci');
    });

    test('fails: multiple comma-separated hosts (libpq multi-host syntax)', () => {
      blocked('host1,host2', 'ci');
    });

    test('fails: a percent-encoded host (never decodes to the literal "localhost")', () => {
      blocked('%6c%6f%63%61%6c%68%6f%73%74', 'ci');
    });

    test('fails: an unparseable / empty-authority URL', () => {
      expect(() =>
        assertLooksDisposable(`postgresql://ci:${PASSWORD}@/ci`),
      ).toThrow();
    });
  });

  describe('query parameters — none allowed, since some redirect the real target', () => {
    test('fails: a `host` override query parameter', () => {
      expect(() =>
        assertLooksDisposable(`postgresql://ci:${PASSWORD}@localhost/ci?host=evil.example.com`),
      ).toThrow();
    });

    test('fails: any other query parameter too, even a harmless-looking one', () => {
      expect(() =>
        assertLooksDisposable(`postgresql://ci:${PASSWORD}@localhost/ci?sslmode=disable`),
      ).toThrow();
    });

    test('passes: no query string at all', () => {
      ok('localhost', 'ci');
    });
  });

  describe('error messages never leak the URL or password', () => {
    const urls = [
      `postgresql://ci:${PASSWORD}@evil.example.com/ci`,
      `postgresql://ci:${PASSWORD}@localhost/breadsheet`,
      `postgresql://ci:${PASSWORD}@localhost/ci?host=evil.example.com`,
      `postgresql://ci:${PASSWORD}@host1,host2/ci`,
      'not a url at all',
    ];

    test.each(urls)('%s', (url) => {
      try {
        assertLooksDisposable(url);
        throw new Error('expected assertLooksDisposable to throw for this input');
      } catch (err) {
        const message = (err as Error).message;
        expect(message).not.toContain(PASSWORD);
        expect(message).not.toContain(url);
      }
    });
  });
});

describe('hasIntegrationDbEnv', () => {
  const originalUrl = process.env[DB_TEST_ENV_VAR];
  const originalActive = process.env[DB_ACTIVE_ENV_VAR];

  test('false when neither var is set', () => {
    delete process.env[DB_TEST_ENV_VAR];
    delete process.env[DB_ACTIVE_ENV_VAR];
    expect(hasIntegrationDbEnv()).toBe(false);
    restore();
  });

  test('false when only TEST_DATABASE_URL is set — exporting it must not be enough on its own', () => {
    process.env[DB_TEST_ENV_VAR] = 'postgresql://ci:ci@localhost/ci';
    delete process.env[DB_ACTIVE_ENV_VAR];
    expect(hasIntegrationDbEnv()).toBe(false);
    restore();
  });

  test('false when only INTEGRATION_DB_ACTIVE is set', () => {
    delete process.env[DB_TEST_ENV_VAR];
    process.env[DB_ACTIVE_ENV_VAR] = '1';
    expect(hasIntegrationDbEnv()).toBe(false);
    restore();
  });

  test('true when both are set', () => {
    process.env[DB_TEST_ENV_VAR] = 'postgresql://ci:ci@localhost/ci';
    process.env[DB_ACTIVE_ENV_VAR] = '1';
    expect(hasIntegrationDbEnv()).toBe(true);
    restore();
  });

  function restore() {
    if (originalUrl === undefined) delete process.env[DB_TEST_ENV_VAR];
    else process.env[DB_TEST_ENV_VAR] = originalUrl;
    if (originalActive === undefined) delete process.env[DB_ACTIVE_ENV_VAR];
    else process.env[DB_ACTIVE_ENV_VAR] = originalActive;
  }
});
