const { AndroidConfig, withAndroidManifest } = require('@expo/config-plugins');

// Fold/unfold can change density. Without it in configChanges, Android recreates
// MainActivity and loses in-memory navigation state. Leave orientation unchanged.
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
