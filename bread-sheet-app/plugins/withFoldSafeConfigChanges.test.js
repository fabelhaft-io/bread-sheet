const { addDensityToConfigChanges, CONFIG_CHANGES_ATTRIBUTE } = require('./withFoldSafeConfigChanges');

// TICKET-P9-017 — a fold/unfold posture change that isn't listed in
// MainActivity's `android:configChanges` restarts the activity and drops
// in-memory navigation state (confirmed on a real Android emulator fold
// profile, before this plugin existed, switching away from and back to the
// Groups tab landed back on Home). `density` was missing from the value
// Expo's own base template ships; this plugin adds it without disturbing
// anything else already declared there.

function manifestWithMainActivity(configChanges) {
  const activityAttrs = { 'android:name': '.MainActivity' };
  if (configChanges !== undefined) activityAttrs[CONFIG_CHANGES_ATTRIBUTE] = configChanges;
  return {
    manifest: {
      application: [
        {
          $: { 'android:name': '.MainApplication' },
          activity: [{ $: activityAttrs }],
        },
      ],
    },
  };
}

describe('withFoldSafeConfigChanges — addDensityToConfigChanges', () => {
  it('appends density to the base template value, preserving every existing category', () => {
    const input = manifestWithMainActivity(
      'keyboard|keyboardHidden|orientation|screenSize|screenLayout|uiMode|smallestScreenSize|assetsPaths',
    );
    const result = addDensityToConfigChanges(input);
    const value = result.manifest.application[0].activity[0].$[CONFIG_CHANGES_ATTRIBUTE];
    expect(value).toBe(
      'keyboard|keyboardHidden|orientation|screenSize|screenLayout|uiMode|smallestScreenSize|assetsPaths|density',
    );
  });

  it('is idempotent — running twice does not duplicate density', () => {
    const input = manifestWithMainActivity('screenSize|smallestScreenSize');
    const once = addDensityToConfigChanges(input);
    const twice = addDensityToConfigChanges(once);
    const value = twice.manifest.application[0].activity[0].$[CONFIG_CHANGES_ATTRIBUTE];
    expect(value).toBe('screenSize|smallestScreenSize|density');
  });

  it('is a no-op if the attribute is already present (any position)', () => {
    const input = manifestWithMainActivity('density|screenSize');
    const result = addDensityToConfigChanges(input);
    expect(result.manifest.application[0].activity[0].$[CONFIG_CHANGES_ATTRIBUTE]).toBe('density|screenSize');
  });

  it('leaves the manifest alone when configChanges is missing entirely, rather than inventing one', () => {
    const input = manifestWithMainActivity(undefined);
    const result = addDensityToConfigChanges(input);
    expect(result.manifest.application[0].activity[0].$[CONFIG_CHANGES_ATTRIBUTE]).toBeUndefined();
  });

  it('throws the same assertion @expo/config-plugins would if MainActivity is missing', () => {
    const noActivity = { manifest: { application: [{ $: { 'android:name': '.MainApplication' }, activity: [] }] } };
    expect(() => addDensityToConfigChanges(noActivity)).toThrow(/MainActivity/);
  });
});
