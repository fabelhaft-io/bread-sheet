# P9-017 findings: layouts for foldables and tablets

**Verdict: PASS.** Two independent reviews (DeepSeek V4.1 Flash) blocked; every code finding was fixed and
checked again by the coordinator in the browser and on an Android 17 emulator with a release build.

| Finding | Outcome |
|---|---|
| Taste slider measured itself but never changed width | Slider restored; photo and rating go side by side from 720 dp, where the 372 dp stepper row fits |
| Groups lost its spacing, also on phones | Restored, including the tighter spacing on small phones |
| Group and profile pages stretched on tablets | Capped at 900 dp |
| Buttons on the scan tab stayed in the viewfinder after turning back to portrait (Android keeps removed styles) | Both states set the same properties |
| Lowest scan button touched the system bar next to the side rail | Bottom inset added |
| `density` in `configChanges` cut content off after a density change | Plugin removed; a density change restarts the activity, a normal fold doesn't change density |

**Checked on the emulator:** phone, foldable (2076x2152) and tablet, portrait and landscape. Phones don't
rotate. After phone, tablet, landscape and back, the scan controls are at the same coordinates. Dialogs switch
both ways. **In the browser:** phone screenshots are pixel-identical to before; typed text and an open dialog
survive a resize (`e2e/responsive-resize.spec.ts`).

**Not checked:** a physical foldable; keeping half-entered text while folding on Android without a density
change (the simulation used so far also changed density).

**Simplicity & maintainability:** one place for breakpoints, three small layout helpers, no new dependency.
