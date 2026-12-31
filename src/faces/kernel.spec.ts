import { inWorker, nearestMeans, shared } from './kernel';
import { NEAREST, rankFromMeans, rankPeople } from './match';

const DIM = 16;
let seed = 7;
const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
const vec = () => Array.from({ length: DIM }, rand);

describe('nearestMeans', () => {
  const names = ['Ana', 'Beto', 'Caro'];
  const refs = Array.from({ length: 40 }, (_, i) => ({
    e: vec(),
    p: i % 3,
    photo: i % 7,
  }));
  const people = names.map((personName, p) => ({
    personName,
    encodings: refs.filter((r) => r.p === p).map((r) => r.e),
  }));
  const pack = (photoOf: number[]) =>
    [
      shared(
        refs.map((r) => r.e),
        DIM,
      ),
      Int32Array.from(refs, (r) => r.p),
      Int32Array.from(photoOf),
    ] as const;

  it('ranks people exactly like rankPeople, to the last digit', () => {
    const queries = Array.from({ length: 10 }, vec);
    const means = nearestMeans(
      shared(queries, DIM),
      new Int32Array(10).fill(-1),
      ...pack(refs.map((r) => r.photo)),
      names.length,
      DIM,
      NEAREST,
    );
    queries.forEach((q, i) => {
      expect(rankFromMeans(means.subarray(i * 3, i * 3 + 3), names)).toEqual(
        rankPeople(q, people),
      );
    });
  });

  it('skips the faces of the query photo, and leaves out a person with nothing else to compare', () => {
    const q = refs[0].e; // Ana's, in photo 0
    const photoOf = refs.map((r, i) => (r.p === 0 ? 0 : i)); // every Ana face is in photo 0
    const means = nearestMeans(
      shared([q], DIM),
      Int32Array.from([0]),
      ...pack(photoOf),
      3,
      DIM,
      NEAREST,
    );
    expect(rankFromMeans(means, names).map((r) => r.personName)).not.toContain(
      'Ana',
    );
    const others = people.filter((p) => p.personName !== 'Ana');
    expect(rankFromMeans(means, names)).toEqual(rankPeople(q, others));
  });

  it('gives the same result in a worker', async () => {
    const args = [
      shared([vec(), vec()], DIM),
      Int32Array.from([-1, -1]),
      ...pack(refs.map((r) => r.photo)),
      3,
      DIM,
      NEAREST,
    ] as const;
    expect([...(await inWorker(nearestMeans, ...args))]).toEqual([
      ...nearestMeans(...args),
    ]);
  });
});

describe('inWorker', () => {
  it('rejects when the function throws', async () => {
    await expect(
      inWorker(() => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
  });

  it('rejects when the worker ends without an answer, even with code 0', async () => {
    await expect(inWorker(() => process.exit(0))).rejects.toThrow('no answer');
  });
});
