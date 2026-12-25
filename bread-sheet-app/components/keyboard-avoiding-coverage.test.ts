import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';

/**
 * P9-013 (bug 1): every screen/sheet with a `TextInput` must route its
 * keyboard avoidance through the one shared `KeyboardAvoidingScreen`
 * component, not a bare `KeyboardAvoidingView` — five of these files used
 * `behavior={Platform.OS === 'ios' ? 'padding' : undefined}`, which (per
 * `KeyboardAvoidingView`'s own `render()`) does nothing at all on Android,
 * and two (`product/[id].tsx`, `manage-categories.tsx`) had no keyboard
 * avoidance whatsoever. This is a static, structural check (the kind the
 * dev-team guardrails call out as legitimately checkable without executing
 * anything) that fails the instant a screen regresses to the bare component
 * or a new TextInput screen is added without wiring this in.
 *
 * `headerShown` must also be correct: `true` for a screen rendered under a
 * visible stack header (`(app)`/`(account)` screens, besides the ones that
 * set `headerShown: false`), `false` for a screen/sheet with nothing drawn
 * above it (the `(auth)` screens, the Home tab, and the two bottom-sheet
 * `Modal`s) — see `app/(app)/_layout.tsx` and `app/(account)/_layout.tsx` for
 * the header configuration this mirrors.
 */
const root = join(__dirname, '..');

const SCREENS: { file: string; headerShown: boolean; inputFile?: string }[] = [
  { file: 'app/(auth)/login.tsx', headerShown: false },
  { file: 'app/(auth)/signup.tsx', headerShown: false },
  { file: 'app/(account)/change-email.tsx', headerShown: true },
  { file: 'app/(account)/change-password.tsx', headerShown: true },
  { file: 'app/(account)/upgrade.tsx', headerShown: true },
  { file: 'app/(app)/add-product.tsx', headerShown: true },
  { file: 'app/(app)/add-custom-product.tsx', headerShown: true },
  { file: 'app/(app)/edit-product/[id].tsx', headerShown: true },
  { file: 'app/(app)/manage-categories.tsx', headerShown: true },
  { file: 'app/(app)/group/[id].tsx', headerShown: true, inputFile: 'components/groups/group-members.tsx' },
  { file: 'app/(app)/product/[id].tsx', headerShown: true },
  { file: 'app/(tabs)/groups.tsx', headerShown: false },
  { file: 'components/manual-barcode-sheet.tsx', headerShown: false },
  { file: 'components/category-picker-sheet.tsx', headerShown: false },
];

function read(file: string): string {
  return readFileSync(join(root, file), 'utf8');
}

/** Inputs that sit at the top of their screen, where the keyboard cannot reach them. */
const EXEMPT = ['app/(tabs)/index.tsx'];

function filesWithTextInput(): string[] {
  return ['app', 'components']
    .flatMap((dir) => readdirSync(join(root, dir), { recursive: true }).map((f) => join(dir, String(f))))
    .filter((f) => f.endsWith('.tsx') && !f.endsWith('.test.tsx') && /<TextInput\b/.test(read(f)));
}

describe('KeyboardAvoidingScreen coverage (P9-013)', () => {
  it('lists every file that renders a TextInput, so a new one cannot be forgotten', () => {
    expect(filesWithTextInput().sort()).toEqual([...SCREENS.map((s) => s.inputFile ?? s.file), ...EXEMPT].sort());
  });

  it.each(SCREENS)('$file imports and uses the shared KeyboardAvoidingScreen, not a bare KeyboardAvoidingView', ({ file }) => {
    const source = read(file);
    expect(source).toMatch(/KeyboardAvoidingScreen/);
    expect(source).toMatch(/from ['"]@\/components\/keyboard-avoiding-screen['"]/);
    // Not even an unused import: the raw RN component must not be referenced
    // at all, so nobody can silently fall back to the broken per-screen
    // pattern this ticket removed.
    expect(source).not.toMatch(/\bKeyboardAvoidingView\b/);
  });

  it.each(SCREENS)('$file passes headerShown={$headerShown}', ({ file, headerShown }) => {
    const source = read(file);
    const expected = headerShown ? /headerShown(?!=\{false\})/ : /headerShown=\{false\}/;
    expect(source).toMatch(expected);
  });

  // category-picker-sheet.tsx renders two independent KeyboardAvoidingScreen
  // call sites (the list view and the shared "slide-up card" chrome) — both
  // must be fixed, not just one.
  it('category-picker-sheet.tsx fixes both of its KeyboardAvoidingScreen call sites', () => {
    const source = read('components/category-picker-sheet.tsx');
    const matches = source.match(/<KeyboardAvoidingScreen/g) ?? [];
    expect(matches.length).toBe(2);
  });
});
