// Fallback for using MaterialIcons on Android and web.

import MaterialIcons from '@expo/vector-icons/MaterialIcons';
import { SymbolWeight } from 'expo-symbols';
import { ComponentProps } from 'react';
import { type ColorValue, OpaqueColorValue, type StyleProp, type TextStyle } from 'react-native';

type IconSymbolName = keyof typeof MAPPING;

/**
 * Add your SF Symbols to Material Icons mappings here.
 * - see Material Icons in the [Icons Directory](https://icons.expo.fyi).
 * - see SF Symbols in the [SF Symbols](https://developer.apple.com/sf-symbols/) app.
 */
const MAPPING = {
  'house.fill': 'home',
  'paperplane.fill': 'send',
  'chevron.left.forwardslash.chevron.right': 'code',
  'chevron.right': 'chevron-right',
  'person.fill': 'person',
  'lock.fill': 'lock',
  'envelope.fill': 'email',
  'arrow.right.square': 'logout',
  'person.badge.plus': 'person-add',
  'barcode.viewfinder': 'qr-code-scanner',
  'tag.fill': 'label',
  'person.3.fill': 'groups',
} as const satisfies Record<string, ComponentProps<typeof MaterialIcons>['name']>;

/**
 * An icon component that uses native SF Symbols on iOS, and Material Icons on Android and web.
 * This ensures a consistent look across platforms, and optimal resource usage.
 * Icon `name`s are based on SF Symbols and require manual mapping to Material Icons.
 */
export function IconSymbol({
  name,
  size = 24,
  color,
  style,
}: {
  name: IconSymbolName;
  size?: number;
  color: ColorValue;
  style?: StyleProp<TextStyle>;
  weight?: SymbolWeight;
}) {
  // @expo/vector-icons still types `color` as the pre-RN-0.88 `string | OpaqueColorValue`;
  // RN 0.88's ColorValue (what tabBarIcon hands us) also admits null/number.
  const iconColor = color as string | OpaqueColorValue;
  return <MaterialIcons color={iconColor} size={size} name={MAPPING[name]} style={style} />;
}
