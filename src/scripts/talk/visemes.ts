/**
 * Oculus viseme → ARKit blendshape mixes.
 *
 * Values copied verbatim from TalkingHead's blender/build-visemes-from-arkit.py
 * (https://github.com/met4citizen/TalkingHead/blob/main/blender/build-visemes-from-arkit.py),
 * MIT License, Copyright (c) 2023-2024 Mika Suominen. Full licence text in
 * ./vendor/LICENSE-talkinghead.txt.
 */

/** The 15 Oculus visemes, as LipsyncEn names them (without the `viseme_` prefix). */
export const VISEMES = ['sil', 'PP', 'FF', 'TH', 'DD', 'kk', 'CH', 'SS', 'nn', 'RR', 'aa', 'E', 'I', 'O', 'U'] as const;
export type Viseme = (typeof VISEMES)[number];

export const OVR_TO_ARKIT: Readonly<Record<`viseme_${Viseme}`, Readonly<Record<string, number>>>> = {
  viseme_sil: {},
  viseme_aa: { jawOpen: 0.6 },
  viseme_E: { mouthPressLeft: 0.8, mouthPressRight: 0.8, mouthDimpleLeft: 1.0, mouthDimpleRight: 1.0, jawOpen: 0.3 },
  viseme_I: { mouthPressLeft: 0.6, mouthPressRight: 0.6, mouthDimpleLeft: 0.6, mouthDimpleRight: 0.6, jawOpen: 0.2 },
  viseme_O: { mouthPucker: 1.0, jawForward: 0.6, jawOpen: 0.2 },
  viseme_U: { mouthFunnel: 1.0 },
  viseme_PP: { mouthRollLower: 0.8, mouthRollUpper: 0.8, mouthUpperUpLeft: 0.3, mouthUpperUpRight: 0.3 },
  viseme_FF: {
    mouthPucker: 1.0,
    mouthShrugUpper: 1.0,
    mouthLowerDownLeft: 0.2,
    mouthLowerDownRight: 0.2,
    mouthDimpleLeft: 1.0,
    mouthDimpleRight: 1.0,
    mouthRollLower: 1.0,
  },
  viseme_DD: { mouthPressLeft: 0.8, mouthPressRight: 0.8, mouthFunnel: 0.5, jawOpen: 0.2 },
  viseme_SS: { mouthPressLeft: 0.8, mouthPressRight: 0.8, mouthLowerDownLeft: 0.5, mouthLowerDownRight: 0.5, jawOpen: 0.1 },
  viseme_TH: { mouthRollUpper: 0.6, jawOpen: 0.2, tongueOut: 0.4 },
  viseme_CH: { mouthPucker: 0.5, jawOpen: 0.2 },
  viseme_RR: { mouthPucker: 0.5, jawOpen: 0.2 },
  viseme_kk: {
    mouthLowerDownLeft: 0.4,
    mouthLowerDownRight: 0.4,
    mouthDimpleLeft: 0.3,
    mouthDimpleRight: 0.3,
    mouthFunnel: 0.3,
    mouthPucker: 0.3,
    jawOpen: 0.15,
  },
  viseme_nn: {
    mouthLowerDownLeft: 0.4,
    mouthLowerDownRight: 0.4,
    mouthDimpleLeft: 0.3,
    mouthDimpleRight: 0.3,
    mouthFunnel: 0.3,
    mouthPucker: 0.3,
    jawOpen: 0.15,
    tongueOut: 0.2,
  },
};

/** Every ARKit key the table above can produce, in a stable order. */
export const VISEME_ARKIT_KEYS: readonly string[] = [
  ...new Set(Object.values(OVR_TO_ARKIT).flatMap((mix) => Object.keys(mix))),
].sort();
