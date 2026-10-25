import { randomUUID } from 'node:crypto';
import {
  challengeMet, documentMatch, maxPairwise, newChallenges, SAME_FACE_MAX, yawOf,
  type Challenge, type DocumentMatch,
} from './geometry';
import type { FaceFound } from './engine';

/**
 * The selfie check: is a live person in front of the camera, and is it the
 * person on the document?
 *
 * ## Why the server judges it
 *
 * RWA-Experts runs its liveness challenges in the browser and accepts the
 * verdict the browser reports. Here the browser only takes the pictures. It
 * asks the server for a session, which fixes a random order of head turns
 * and expires in minutes; it photographs the applicant at each instruction;
 * the server then finds the face in every photo and measures the turns
 * itself.
 *
 * ## What it proves, and what it does not
 *
 * A photo held up to the camera cannot turn its head, and a recording made
 * in advance does not know which way to turn first. That stops the common
 * attacks. It does not stop a live deepfake fed into the browser as a fake
 * camera; nothing short of certified presentation-attack detection does,
 * and the reviewer still sees the selfie next to the document.
 */

export const SESSION_TTL_MS = 3 * 60_000;

export interface LivenessSession {
  id: string;
  userId: string;
  challenges: Challenge[];
  expiresAt: number;
}

/** In memory: a session lives three minutes and is used once. */
export class LivenessSessions {
  private readonly sessions = new Map<string, LivenessSession>();
  constructor(private readonly now: () => number = Date.now, private readonly random: () => number = Math.random) {}

  start(userId: string): LivenessSession {
    for (const [id, s] of this.sessions) if (s.expiresAt < this.now()) this.sessions.delete(id);
    const s: LivenessSession = { id: randomUUID(), userId, challenges: newChallenges(this.random), expiresAt: this.now() + SESSION_TTL_MS };
    this.sessions.set(s.id, s);
    return s;
  }

  /** The session, once: taking it ends it, whatever the photos turn out to show. */
  take(id: string, userId: string): LivenessSession | 'expired' | null {
    const s = this.sessions.get(id);
    if (!s || s.userId !== userId) return null;
    this.sessions.delete(id);
    return s.expiresAt < this.now() ? 'expired' : s;
  }
}

export interface StepResult {
  challenge: Challenge;
  faces: number;
  yaw: number | null;
  met: boolean;
}

export type LivenessVerdict = 'passed' | 'failed';
/** What the applicant is told: enough to retry, not a tutorial in passing. */
export type RetryReason = 'no_face' | 'several_faces' | 'not_confirmed';

export interface LivenessCheck {
  state: 'done';
  checkedAt: string;
  verdict: LivenessVerdict;
  steps: StepResult[];
  /** Largest distance between any two of the selfies. */
  sameFaceDistance: number | null;
  sameFace: boolean;
  document: DocumentMatch;
  documentDistance: number | null;
  retry: RetryReason | null;
}

export function judge(
  challenges: Challenge[],
  frames: FaceFound[][],
  documentFaces: FaceFound[] | null,
  now: Date,
): LivenessCheck {
  const steps: StepResult[] = challenges.map((challenge, i) => {
    const faces = frames[i] ?? [];
    const yaw = faces.length === 1 ? yawOf(faces[0].landmarks) : null;
    return { challenge, faces: faces.length, yaw: yaw === null ? null : Math.round(yaw * 1000) / 1000, met: yaw !== null && challengeMet(challenge, yaw) };
  });

  const singles = frames.filter((f) => f.length === 1).map((f) => f[0].descriptor);
  const sameFaceDistance = singles.length === challenges.length ? maxPairwise(singles) : null;
  const sameFace = sameFaceDistance !== null && sameFaceDistance <= SAME_FACE_MAX;

  // The straight-on selfies are compared with the document photo; a turned
  // head is a poorer likeness and adds nothing.
  const straight = challenges.map((c, i) => (c === 'straight' && frames[i]?.length === 1 ? frames[i][0].descriptor : null))
    .filter((d): d is number[] => !!d);
  const docFace = documentFaces?.[0] ?? null;
  const documentDistance = docFace && straight.length
    ? Math.min(...straight.map((d) => maxPairwise([d, docFace.descriptor])))
    : null;

  const passed = steps.every((s) => s.met) && sameFace;
  const retry: RetryReason | null = passed ? null
    : steps.some((s) => s.faces === 0) ? 'no_face'
      : steps.some((s) => s.faces > 1) ? 'several_faces'
        : 'not_confirmed';

  return {
    state: 'done',
    checkedAt: now.toISOString(),
    verdict: passed ? 'passed' : 'failed',
    steps,
    sameFaceDistance: sameFaceDistance === null ? null : Math.round(sameFaceDistance * 1000) / 1000,
    sameFace,
    document: documentMatch(documentDistance),
    documentDistance: documentDistance === null ? null : Math.round(documentDistance * 1000) / 1000,
    retry,
  };
}
