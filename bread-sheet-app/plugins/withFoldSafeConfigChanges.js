// TICKET-P9-017 — large-screen layouts (foldables, tablets, split screen).
//
// Found on a real Android emulator (fold profile) running the build from
// before this ticket: folding or unfolding mid-session — phone posture to
// unfolded/tablet posture and back — restarted MainActivity, which threw
// away in-memory navigation state (the user had been on Groups; after the
// fold transition the app was back on Home).
//
// Root cause, confirmed from the actual generated manifest (the base
// `expo-template-bare-minimum` AndroidManifest.xml, inspected directly, not
// inferred — `npx expo config` on this project renders the same value, since
// no installed plugin touches `android:configChanges` at all, searched across
// every plugin in `node_modules/@expo` and `node_modules/expo-camera`,
// `react-native-screens`):
//
//   android:configChanges="keyboard|keyboardHidden|orientation|screenSize|
//                           screenLayout|uiMode|smallestScreenSize|assetsPaths"
//
// `density` is missing. A fold/unfold posture change on a foldable can
// change the effective screen density (and does, on the emulator fold
// profiles) in addition to size/smallestSize/layout — Android handles any
// *listed* config change itself (the activity is just notified via
// `onConfigurationChanged`), but a config change in a category NOT listed
// destroys and recreates the activity, which is exactly the state loss
// reported. This plugin adds `density` to the existing list (every other
// category that's already there is preserved byte-for-byte) so folding never
// restarts the activity, matching the behaviour `orientation`/`screenSize`/
// `smallestScreenSize` already got for free.
//
// Deliberately NOT a device-class or orientation change — `app.json` keeps
// `"orientation": "portrait"`, which sets `android:screenOrientation` on the
// same activity via Expo's own `withOrientation` plugin; this plugin only
// ever edits `android:configChanges`, and does nothing if that attribute is
// ever absent (fails closed to "leave it alone" rather than guessing a full
// value).
const { AndroidConfig, withAndroidManifest } = require('@expo/config-plugins');

const CONFIG_CHANGES_ATTRIBUTE = 'android:configChanges';
const REQUIRED_CATEGORY = 'density';

function addDensityToConfigChanges(androidManifest) {
  const mainActivity = AndroidConfig.Manifest.getMainActivityOrThrow(androidManifest);
  const current = mainActivity.$[CONFIG_CHANGES_ATTRIBUTE];
  if (typeof current !== 'string' || current.length === 0) {
    // Nothing to extend — leave whatever (or nothing) is there alone rather
    // than inventing a full attribute value from scratch.
    return androidManifest;
  }
  const categories = current.split('|').filter(Boolean);
  if (!categories.includes(REQUIRED_CATEGORY)) {
    categories.push(REQUIRED_CATEGORY);
  }
  mainActivity.$[CONFIG_CHANGES_ATTRIBUTE] = categories.join('|');
  return androidManifest;
}

const withFoldSafeConfigChanges = (config) =>
  withAndroidManifest(config, (config) => {
    config.modResults = addDensityToConfigChanges(config.modResults);
    return config;
  });

module.exports = withFoldSafeConfigChanges;
// Exposed for unit testing the pure mutator without going through the full
// config-plugin pipeline (`withAndroidManifest`, a real `expo prebuild`).
module.exports.addDensityToConfigChanges = addDensityToConfigChanges;
module.exports.CONFIG_CHANGES_ATTRIBUTE = CONFIG_CHANGES_ATTRIBUTE;
