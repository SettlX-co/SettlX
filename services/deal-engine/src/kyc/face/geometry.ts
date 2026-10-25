/**
 * The measurable parts of a selfie check, without any model: which way a
 * head is turned, whether photos show one face, and how close two faces are.
 *
 * ## Head turn from 68 landmarks
 *
 * Points 0 and 16 are the two ends of the jaw line, 30 is the tip of the
 * nose. Facing the camera, the nose sits midway between the jaw ends; turned,
 * it moves toward one of them. `yaw` is that offset as a share of the jaw's
 * width: about 0 facing forward, and 0.2-0.4 for a clear turn.
 *
 * Sign, in the image as the camera captured it (not a mirrored preview):
 * the subject's left is the image's right. Turning to THEIR left moves the
 * nose toward image-right, the jaw end at point 16 -- positive yaw.
 */

export interface Point { x: number; y: number }

export type Challenge = 'straight' | 'turn_left' | 'turn_right';

/** A clear turn is at least this; facing forward is within STRAIGHT_MAX. */
export const TURN_MIN = 0.15;
export const STRAIGHT_MAX = 0.1;

const dist = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

export function yawOf(landmarks: Point[]): number {
  if (landmarks.length < 68) throw new Error('68 landmarks expected');
  const left = landmarks[0], right = landmarks[16], nose = landmarks[30];
  const width = dist(left, right);
  if (!width) return 0;
  return (dist(nose, left) - dist(nose, right)) / width;
}

export function challengeMet(challenge: Challenge, yaw: number): boolean {
  if (challenge === 'straight') return Math.abs(yaw) <= STRAIGHT_MAX;
  if (challenge === 'turn_left') return yaw >= TURN_MIN;
  return yaw <= -TURN_MIN;
}

/**
 * A random order for the two turns, between two straight looks. The order is
 * the part a recording cannot know in advance; the straight frames are the
 * ones compared with the document.
 */
export function newChallenges(random: () => number = Math.random): Challenge[] {
  const turns: Challenge[] = random() < 0.5 ? ['turn_left', 'turn_right'] : ['turn_right', 'turn_left'];
  return ['straight', ...turns, 'straight'];
}

export function euclidean(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length) throw new Error('descriptor lengths differ');
  let s = 0;
  for (let i = 0; i < a.length; i++) s += (a[i] - b[i]) ** 2;
  return Math.sqrt(s);
}

/**
 * Distances between face descriptors (face-api's 128-number encodings).
 * The model's authors put "same person" below 0.6 for good photos. An ID
 * photo is small, years old and printed, so the bands are drawn more
 * cautiously, and the middle band is for a person to judge.
 */
export const SAME_FACE_MAX = 0.55;
export const DOCUMENT_MATCH_MAX = 0.5;
export const DOCUMENT_UNCERTAIN_MAX = 0.62;

export type DocumentMatch = 'match' | 'uncertain' | 'no_match' | 'no_document_face';

export function documentMatch(distance: number | null): DocumentMatch {
  if (distance === null) return 'no_document_face';
  if (distance <= DOCUMENT_MATCH_MAX) return 'match';
  if (distance <= DOCUMENT_UNCERTAIN_MAX) return 'uncertain';
  return 'no_match';
}

/** Largest pairwise distance: every photo must be the same person as every other. */
export function maxPairwise(descriptors: ArrayLike<number>[]): number {
  let max = 0;
  for (let i = 0; i < descriptors.length; i++) {
    for (let j = i + 1; j < descriptors.length; j++) max = Math.max(max, euclidean(descriptors[i], descriptors[j]));
  }
  return max;
}
