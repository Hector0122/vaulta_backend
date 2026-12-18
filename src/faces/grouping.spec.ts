import {
  GROUP_LIMIT,
  centroid,
  groupsFromRoots,
  linkFaces,
  linkInWorker,
} from './grouping';

const DIM = 8;
/** A unit vector pointing mostly along axis `who`, nudged by `jitter` along the last axis. */
const face = (who: number, jitter = 0): number[] => {
  const v = Array.from({ length: DIM }, (_, k) => (k === who ? 1 : 0));
  v[DIM - 1] += jitter;
  const n = Math.hypot(...v);
  return v.map((x) => x / n);
};
const pack = (faces: number[][]) => Float32Array.from(faces.flat());

describe('grouping', () => {
  const faces = [
    face(0),
    face(0, 0.1),
    face(0, 0.2),
    face(1),
    face(1, 0.1),
    face(2),
  ];
  const photos = Int32Array.from([0, 1, 2, 3, 4, 5]);

  it('puts the faces of each person together and keeps people apart', () => {
    const roots = linkFaces(pack(faces), photos, DIM, GROUP_LIMIT);
    expect(new Set([roots[0], roots[1], roots[2]]).size).toBe(1);
    expect(roots[3]).toBe(roots[4]);
    expect(roots[0]).not.toBe(roots[3]);
    expect(roots[5]).not.toBe(roots[0]);
    expect(roots[5]).not.toBe(roots[3]);
  });

  it('never links two faces of the same photo (twins, mirrors, a face on a shirt)', () => {
    const roots = linkFaces(
      pack([face(0), face(0)]),
      Int32Array.from([7, 7]),
      DIM,
      GROUP_LIMIT,
    );
    expect(roots[0]).not.toBe(roots[1]);
  });

  it('gives the same groups when run in a worker', async () => {
    const roots = await linkInWorker(pack(faces), photos, DIM, GROUP_LIMIT);
    expect([...roots]).toEqual([
      ...linkFaces(pack(faces), photos, DIM, GROUP_LIMIT),
    ]);
  });

  it('keeps groups of 3 or more, biggest first', () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    expect(
      groupsFromRoots(ids, Int32Array.from([5, 1, 1, 1, 5, 5, 5])),
    ).toEqual([
      ['a', 'e', 'f', 'g'],
      ['b', 'c', 'd'],
    ]);
  });

  it('the stand-in face of a group is a unit vector between its faces', () => {
    const c = centroid([face(0), face(1)]);
    expect(Math.hypot(...c)).toBeCloseTo(1);
    expect(c[0]).toBeCloseTo(c[1]);
  });
});
