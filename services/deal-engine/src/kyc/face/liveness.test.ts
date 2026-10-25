import { yawOf, challengeMet, newChallenges, documentMatch, type Point, type Challenge } from './geometry';
import { judge, LivenessSessions, SESSION_TTL_MS } from './liveness';
import type { FaceFound } from './engine';

/** 68 landmarks with the jaw ends 200px apart and the nose shifted by `noseShift`. */
function landmarks(noseShift: number): Point[] {
  const pts: Point[] = Array.from({ length: 68 }, () => ({ x: 200, y: 200 }));
  pts[0] = { x: 100, y: 200 };
  pts[16] = { x: 300, y: 200 };
  pts[30] = { x: 200 + noseShift, y: 230 };
  return pts;
}

/** A face whose descriptor is `base` nudged by `noise` in every dimension. */
function face(noseShift: number, base: number, noise = 0): FaceFound {
  return {
    score: 0.99, area: 0.2, landmarks: landmarks(noseShift),
    descriptor: Array.from({ length: 128 }, (_, i) => base + (i % 2 ? noise : -noise)),
  };
}

const NOW = new Date('2026-10-25T12:00:00Z');
const ORDER: Challenge[] = ['straight', 'turn_left', 'turn_right', 'straight'];
const SHIFT: Record<Challenge, number> = { straight: 0, turn_left: 60, turn_right: -60 };
const live = (order: Challenge[], base = 0.1) => order.map((c) => [face(SHIFT[c], base, 0.001)]);

describe('head turns', () => {
  it('reads a turn to the subject\'s left as positive yaw, in the unmirrored image', () => {
    expect(yawOf(landmarks(0))).toBeCloseTo(0, 5);
    expect(yawOf(landmarks(60))).toBeGreaterThan(0.15);
    expect(yawOf(landmarks(-60))).toBeLessThan(-0.15);
    expect(challengeMet('turn_left', yawOf(landmarks(60)))).toBe(true);
    expect(challengeMet('turn_right', yawOf(landmarks(60)))).toBe(false);
  });

  it('does not count a slight turn as either a turn or looking straight', () => {
    const slight = yawOf(landmarks(13));
    expect(challengeMet('straight', slight)).toBe(false);
    expect(challengeMet('turn_left', slight)).toBe(false);
  });

  it('puts the two turns in a random order between two straight looks', () => {
    expect(newChallenges(() => 0.1)).toEqual(['straight', 'turn_left', 'turn_right', 'straight']);
    expect(newChallenges(() => 0.9)).toEqual(['straight', 'turn_right', 'turn_left', 'straight']);
  });
});

describe('judging a selfie check', () => {
  const docFace = [face(0, 0.1, 0.02)];

  it('passes a live person who turns as asked, and matches them to the document', () => {
    const r = judge(ORDER, live(ORDER), docFace, NOW);
    expect(r).toMatchObject({ verdict: 'passed', sameFace: true, document: 'match', retry: null });
    expect(r.steps.map((s) => s.met)).toEqual([true, true, true, true]);
  });

  // A recording made in advance turned left first; this session asked for right first.
  it('fails a recording whose turns come in the wrong order', () => {
    const recorded: Challenge[] = ['straight', 'turn_left', 'turn_right', 'straight'];
    const asked: Challenge[] = ['straight', 'turn_right', 'turn_left', 'straight'];
    const r = judge(asked, live(recorded), docFace, NOW);
    expect(r.verdict).toBe('failed');
    expect(r.retry).toBe('not_confirmed');
  });

  // A printed photo or a still on a screen cannot turn its head.
  it('fails a still photo held up to the camera', () => {
    const still = ORDER.map(() => [face(0, 0.1)]);
    expect(judge(ORDER, still, docFace, NOW).verdict).toBe('failed');
  });

  it('fails when the turns are done by different people', () => {
    const frames = live(ORDER);
    frames[2] = [face(SHIFT.turn_right, 0.9)];
    const r = judge(ORDER, frames, docFace, NOW);
    expect(r.sameFace).toBe(false);
    expect(r.verdict).toBe('failed');
  });

  it('tells the applicant to retry when no face, or more than one, was seen', () => {
    const none = live(ORDER); none[1] = [];
    expect(judge(ORDER, none, docFace, NOW).retry).toBe('no_face');
    const two = live(ORDER); two[3] = [face(0, 0.1), face(0, 0.5)];
    expect(judge(ORDER, two, docFace, NOW).retry).toBe('several_faces');
  });

  it('passes liveness but reports no match when the document shows someone else', () => {
    const r = judge(ORDER, live(ORDER), [face(0, 0.2)], NOW);
    expect(r.verdict).toBe('passed');
    expect(r.document).toBe('no_match');
  });

  it('says so when the document has no face to compare', () => {
    expect(judge(ORDER, live(ORDER), [], NOW).document).toBe('no_document_face');
    expect(judge(ORDER, live(ORDER), null, NOW).document).toBe('no_document_face');
  });

  it('puts a borderline document likeness in the middle band, for a person to judge', () => {
    expect(documentMatch(0.45)).toBe('match');
    expect(documentMatch(0.58)).toBe('uncertain');
    expect(documentMatch(0.7)).toBe('no_match');
  });
});

describe('sessions', () => {
  it('can be used once, by the user it was issued to, before it expires', () => {
    let t = 1_000;
    const s = new LivenessSessions(() => t);
    const a = s.start('alice');
    expect(s.take(a.id, 'bob')).toBeNull();
    expect(s.take(a.id, 'alice')).toMatchObject({ id: a.id });
    expect(s.take(a.id, 'alice')).toBeNull();

    const b = s.start('alice');
    t += SESSION_TTL_MS + 1;
    expect(s.take(b.id, 'alice')).toBe('expired');
  });
});
