import { useCallback, useEffect, useState } from 'react';
import { LayoutChangeEvent, Platform, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { scheduleOnRN } from 'react-native-worklets';
import Animated, { useAnimatedStyle, useSharedValue, withSpring } from 'react-native-reanimated';

import { scoreFillColor, scoreTextColor, type ScoreTheme } from '@/lib/score-color';
import { useWindowClass } from '@/hooks/use-window-class';

// ─── TasteSlider ──────────────────────────────────────────────────────────────
//
// UX design:
//   • Large score badge front and centre — "–/10" with a neutral border and no
//     filled track until the user has actually chosen a score (TICKET-P9-015:
//     "no accidental 5.0" — a product nobody has rated yet must not look
//     already rated at the midpoint).
//   • Horizontal draggable track (snaps to 0.5) — tap anywhere to jump
//   • –0.5 / +0.5 stepper buttons for fine control; from the unset state both
//     jump straight to 5.0 (there is no existing value to step from)
//   • Filled track colour transitions amber → green (decorative — not
//     contrast-adjusted; see `lib/score-color.ts`)
//   • Tick marks at whole numbers
//
// Gesture implementation uses react-native-gesture-handler so the iOS back
// swipe and the vertical ScrollView are disambiguated at the native level
// (failOffsetY / activeOffsetX), eliminating the race that PanResponder lost.
//
export interface TasteSliderProps {
  /** `null` means "not chosen yet" — 0 is a valid, distinct, chosen score. */
  value: number | null;
  onChange: (v: number) => void;
  /** Drives the WCAG-safe score text colour — see `lib/score-color.ts`. */
  theme: ScoreTheme;
}

// TICKET-P9-017: the track used to be a hardcoded 280 px, which on a wide
// medium/expanded form column either looked stranded in a sea of empty
// space or — on a narrow split-screen window — never had the chance to
// shrink to fit. `DEFAULT_TRACK_WIDTH` is both the literal width kept at
// `compact` (pixel-identical to pre-ticket, never measured — a resize at
// this class must not be observable) and the guess rendered before the
// container's first `onLayout` at medium/expanded; every layout after that
// measures the real available width and clamps it between `MIN_TRACK_WIDTH`
// (still comfortably draggable) and `MAX_TRACK_WIDTH` (a slider wider than
// this reads as oversized, not more precise).
const DEFAULT_TRACK_WIDTH = 280;
const MIN_TRACK_WIDTH = 220;
const MAX_TRACK_WIDTH = 420;
// Stepper buttons (40 px each) + the row's two 12 px gaps either side of the
// track — subtracted from the measured row width to get the space actually
// left for the track itself.
const STEPPER_CHROME_WIDTH = 40 + 40 + 12 + 12;

export function TasteSlider({ value, onChange, theme }: TasteSliderProps) {
  const MIN = 0;
  const MAX = 10;
  const STEP = 0.5;
  const isUnset = value === null;

  // Measuring is skipped entirely at `compact` — the slider must stay
  // pixel-identical to pre-ticket there, never a function of layout.
  const { windowClass } = useWindowClass();
  const isCompact = windowClass === 'compact';

  const [measuredTrackWidth, setMeasuredTrackWidth] = useState(DEFAULT_TRACK_WIDTH);
  const onStepperRowLayout = useCallback((event: LayoutChangeEvent) => {
    const rowWidth = event.nativeEvent.layout.width;
    const available = rowWidth - STEPPER_CHROME_WIDTH;
    if (available <= 0) return;
    const clamped = Math.max(MIN_TRACK_WIDTH, Math.min(MAX_TRACK_WIDTH, available));
    setMeasuredTrackWidth((current) => (Math.abs(current - clamped) < 1 ? current : clamped));
  }, []);
  const trackWidth = isCompact ? DEFAULT_TRACK_WIDTH : measuredTrackWidth;

  // Thumb pixel position drives both the fill width and thumb left offset.
  // Centred at the unset state purely so a first drag/tap starts the spring
  // from the middle rather than snapping in from an arbitrary edge — the fill
  // and thumb themselves are hidden (not merely transparent-looking) while
  // `isUnset`, via the plain (non-animated) opacity below.
  const thumbX = useSharedValue(((value ?? 5) / MAX) * trackWidth);
  // Captured at gesture start so onUpdate can add translationX to the
  // original position rather than accumulating deltas frame-by-frame.
  const startThumbX = useSharedValue(0);

  // Keep thumb in sync when value changes from the stepper buttons, AND when
  // `trackWidth` itself changes (a fold/unfold or window resize) — the
  // thumb's pixel position is a function of both, so either changing means
  // the old pixel position no longer represents the same score.
  useEffect(() => {
    const target = ((value ?? 5) / MAX) * trackWidth;
    if (Math.abs(thumbX.value - target) > 0.5) {
      thumbX.value = withSpring(target, { damping: 15, stiffness: 180 });
    }
  }, [value, trackWidth, thumbX]);

  const snap = (raw: number) => {
    const clamped = Math.max(MIN, Math.min(MAX, raw));
    return Math.round(clamped / STEP) * STEP;
  };

  // From the unset state, − and + both jump straight to 5.0 — there is no
  // existing numeric value to step from (TICKET-P9-015).
  const step = (dir: 1 | -1) => {
    if (value === null) {
      onChange(5);
      return;
    }
    onChange(snap(value + dir * STEP));
  };

  // Pan: only activates after clearly horizontal movement; fails on vertical
  // movement so the ScrollView and iOS back gesture win those races.
  const panGesture = Gesture.Pan()
    .activeOffsetX([-8, 8])
    .failOffsetY([-8, 8])
    .onBegin(() => {
      startThumbX.value = thumbX.value;
    })
    .onUpdate((e) => {
      const px = Math.max(0, Math.min(trackWidth, startThumbX.value + e.translationX));
      // Writing a Reanimated shared value inside a worklet is the intended API;
      // react-hooks/immutability doesn't model shared values and false-positives here.
      // eslint-disable-next-line react-hooks/immutability
      thumbX.value = px;
      const snapped = Math.round(Math.max(MIN, Math.min(MAX, (px / trackWidth) * MAX)) / STEP) * STEP;
      scheduleOnRN(onChange, snapped);
    });

  // Tap: jumps to the tapped position with a snappy spring.
  const tapGesture = Gesture.Tap()
    .onEnd((e) => {
      const px = Math.max(0, Math.min(trackWidth, e.x));
      // eslint-disable-next-line react-hooks/immutability -- Reanimated shared-value write in a worklet
      thumbX.value = withSpring(px, { damping: 25, stiffness: 300 });
      const snapped = Math.round(Math.max(MIN, Math.min(MAX, (px / trackWidth) * MAX)) / STEP) * STEP;
      scheduleOnRN(onChange, snapped);
    });

  // Race: the first to activate wins — pan for drags, tap for short presses.
  const gesture = Gesture.Race(panGesture, tapGesture);

  const fillStyle = useAnimatedStyle(() => ({ width: thumbX.value }));
  const thumbStyle = useAnimatedStyle(() => ({ left: thumbX.value }));

  const neutralColor = theme === 'dark' ? '#6b7177' : '#8A9096';
  const color = isUnset ? neutralColor : scoreTextColor(value, theme, 'large');
  const fillColor = isUnset ? neutralColor : scoreFillColor(value);

  const valueLabel = isUnset ? 'Not chosen' : `${value % 1 === 0 ? value.toFixed(1) : value} out of 10`;

  return (
    <View
      style={[sliderStyles.container, !isCompact && sliderStyles.containerStretch]}
      // Slider accessibility (TICKET-P9-015): one adjustable control exposing
      // its own label/value text, including the "not chosen" state, rather
      // than relying on the badge's visible text alone (screen readers don't
      // read a plain <Text> digit as "7 out of 10").
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel="Taste score"
      accessibilityValue={{ min: MIN, max: MAX, now: value ?? undefined, text: valueLabel }}
      accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
      onAccessibilityAction={(event) => {
        if (event.nativeEvent.actionName === 'increment') step(1);
        else if (event.nativeEvent.actionName === 'decrement') step(-1);
      }}
    >
      {/* Score badge */}
      <View style={[sliderStyles.badge, { borderColor: color }]}>
        <Text style={[sliderStyles.scoreText, { color }]}>
          {isUnset ? '–' : value % 1 === 0 ? value.toFixed(1) : value.toString()}
        </Text>
        <Text style={sliderStyles.outOfText}>/10</Text>
      </View>

      {/* Stepper row — measured (medium/expanded only) so the track can be
          sized against the real available width rather than a hardcoded
          280. onLayout is only wired up when it can change anything; at
          compact the row never stretches, so its measured width would
          just echo the already-fixed track back. */}
      <View
        testID="taste-stepper-row"
        style={sliderStyles.stepperRow}
        onLayout={isCompact ? undefined : onStepperRowLayout}
      >
        <TouchableOpacity
          testID="taste-step-minus"
          accessibilityLabel="Decrease score"
          style={[sliderStyles.stepBtn, value !== null && value <= MIN && sliderStyles.stepBtnDisabled]}
          onPress={() => step(-1)}
          disabled={value !== null && value <= MIN}
          hitSlop={12}
        >
          <Text
            style={[
              sliderStyles.stepBtnText,
              value !== null && value <= MIN && sliderStyles.stepBtnTextDisabled,
            ]}
          >
            −
          </Text>
        </TouchableOpacity>

        {/* Track — wrapped in a taller hit-area view so the thumb's visual
            overflow is also touchable (track itself is only 8 px tall). */}
        <GestureDetector gesture={gesture}>
          <View style={[sliderStyles.trackHitArea, { width: trackWidth }]}>
            <View testID="taste-track" style={[sliderStyles.track, { width: trackWidth }]}>
              {/* Fill — hidden (not just dim) while unset, per the brief's
                  "neutral slider without a filled track". */}
              <Animated.View
                pointerEvents="none"
                style={[
                  sliderStyles.trackFill,
                  fillStyle,
                  { backgroundColor: fillColor, opacity: isUnset ? 0 : 1 },
                ]}
              />
              {/* Tick marks at whole numbers */}
              {Array.from({ length: 11 }, (_, i) => i).map((n) => (
                <View
                  key={n}
                  style={[
                    sliderStyles.tick,
                    { left: (n / MAX) * trackWidth - 1 },
                    !isUnset && n <= value && sliderStyles.tickFilled,
                  ]}
                />
              ))}
              {/* Thumb */}
              <Animated.View
                pointerEvents="none"
                style={[
                  sliderStyles.thumb,
                  thumbStyle,
                  { backgroundColor: fillColor, opacity: isUnset ? 0 : 1 },
                ]}
              />
            </View>
          </View>
        </GestureDetector>

        <TouchableOpacity
          testID="taste-step-plus"
          accessibilityLabel="Increase score"
          style={[sliderStyles.stepBtn, value !== null && value >= MAX && sliderStyles.stepBtnDisabled]}
          onPress={() => step(1)}
          disabled={value !== null && value >= MAX}
          hitSlop={12}
        >
          <Text
            style={[
              sliderStyles.stepBtnText,
              value !== null && value >= MAX && sliderStyles.stepBtnTextDisabled,
            ]}
          >
            +
          </Text>
        </TouchableOpacity>
      </View>

      {/* Scale labels */}
      <View style={[sliderStyles.labelsRow, { width: trackWidth }]}>
        <Text style={sliderStyles.labelText}>0</Text>
        <Text style={sliderStyles.labelText}>5</Text>
        <Text style={sliderStyles.labelText}>10</Text>
      </View>
    </View>
  );
}

const THUMB_SIZE = 24;
const TRACK_HEIGHT = 8;

const sliderStyles = StyleSheet.create({
  container: {
    alignItems: 'center',
    gap: 20,
    paddingVertical: 8,
  },
  // Applied only at medium/expanded (TICKET-P9-017) — stretches the slider to
  // the full width of whatever column it's in so `stepperRow`'s `onLayout`
  // reports real available space instead of its own shrink-to-fit size.
  // `container`'s own `alignItems: 'center'` still centres every child
  // within that stretched width, so this is a no-op on the actual centred
  // position of the badge/track/labels — only compact skips it entirely.
  containerStretch: {
    alignSelf: 'stretch',
    width: '100%',
  },
  badge: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    borderWidth: 3,
    borderRadius: 20,
    paddingHorizontal: 20,
    paddingVertical: 10,
    gap: 4,
  },
  scoreText: {
    fontSize: 52,
    fontWeight: '800',
    lineHeight: 56,
    letterSpacing: -1,
  },
  outOfText: {
    fontSize: 18,
    fontWeight: '500',
    color: '#999',
    marginBottom: 8,
  },
  stepperRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  stepBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: '#f0ece4',
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepBtnDisabled: {
    opacity: 0.35,
  },
  stepBtnText: {
    fontSize: 24,
    fontWeight: '600',
    color: '#555',
    lineHeight: 28,
  },
  stepBtnTextDisabled: {
    color: '#aaa',
  },
  // Taller transparent wrapper so the thumb's visual overflow is touchable.
  // The track itself is only 8 px tall, which is too narrow to tap reliably.
  trackHitArea: {
    width: 280,
    height: THUMB_SIZE + 20,
    justifyContent: 'center',
    overflow: 'visible',
  },
  track: {
    width: 280,
    height: TRACK_HEIGHT,
    borderRadius: TRACK_HEIGHT / 2,
    backgroundColor: '#e0ddd8',
    justifyContent: 'center',
    overflow: 'visible',
  },
  trackFill: {
    position: 'absolute',
    height: TRACK_HEIGHT,
    borderRadius: TRACK_HEIGHT / 2,
    left: 0,
  },
  tick: {
    position: 'absolute',
    width: 2,
    height: TRACK_HEIGHT + 4,
    borderRadius: 1,
    backgroundColor: '#c8c4bc',
    top: -2,
  },
  tickFilled: {
    backgroundColor: 'rgba(255,255,255,0.6)',
  },
  thumb: {
    position: 'absolute',
    width: THUMB_SIZE,
    height: THUMB_SIZE,
    borderRadius: THUMB_SIZE / 2,
    marginLeft: -(THUMB_SIZE / 2),
    top: -(THUMB_SIZE - TRACK_HEIGHT) / 2,
    elevation: 4,
    ...Platform.select({
      web: { boxShadow: '0px 2px 4px rgba(0,0,0,0.18)' },
      default: {
        shadowColor: '#000',
        shadowOpacity: 0.18,
        shadowOffset: { width: 0, height: 2 },
        shadowRadius: 4,
      },
    }),
  },
  labelsRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    width: 280,
    marginTop: -8,
  },
  labelText: {
    fontSize: 12,
    color: '#aaa',
    fontWeight: '500',
  },
});
