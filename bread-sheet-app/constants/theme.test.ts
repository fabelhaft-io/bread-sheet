import { Colors } from './theme';

it('uses six-digit colours, so an alpha value can be appended', () => {
  for (const color of Object.values(Colors).flatMap((theme) => Object.values(theme))) {
    expect(color).toMatch(/^#[0-9a-f]{6}$/i);
  }
});
