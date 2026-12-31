// Who a face belongs to. A face is compared with the few most similar faces of each named
// person, not with all of them: someone with hundreds of photos (ages, angles, light) is far
// from their own average, so the more photos they had, the less the old average rule matched.

/**
 * Per engine, told apart by measure size. Below `match`, and clearly closer than to anyone else,
 * the face is named without asking; below `suggest` it is only offered (review chips, "buscar más").
 */
const LIMITS: Record<number, { match: number; suggest: number }> = {
  128: { match: 0.45, suggest: 0.55 }, // face-api
  // ArcFace, unit vectors. Leave-one-out on 659 named faces of the real library (17 dic 2026): at 1.0
  // 76% named right, 2% "wrong" (mostly faces misnamed in the base), 22% to review; at 1.2 the right
  // person is the top suggestion 89% of the time. Recalibrate once names are cleaned up.
  512: { match: 1.0, suggest: 1.2 },
};
export const limitsFor = (encoding: number[]) =>
  LIMITS[encoding.length] ?? LIMITS[128];
const MATCH_RATIO = 1.2;
/** How many of a person's closest faces are averaged; more than one so a single wrong name does not spread. */
export const NEAREST = 3;

export interface KnownPerson {
  personName: string;
  encodings: number[][];
}

export interface Ranked {
  personName: string;
  distance: number;
}

/** Mean distance to the NEAREST closest of refs. Stops adding up a ref as soon as it cannot be one of them. */
function nearestMean(encoding: number[], refs: number[][]): number {
  const nearest: number[] = [];
  for (const ref of refs) {
    const limit = nearest.length < NEAREST ? Infinity : nearest[NEAREST - 1];
    let sum = 0;
    for (let i = 0; i < encoding.length && i < ref.length && sum < limit; i++) {
      const d = encoding[i] - ref[i];
      sum += d * d;
    }
    if (sum >= limit) continue;
    nearest.push(sum);
    nearest.sort((x, y) => x - y);
    nearest.length = Math.min(nearest.length, NEAREST);
  }
  return nearest.reduce((s, d) => s + Math.sqrt(d), 0) / nearest.length;
}

/** Named people from most to least similar; distance is the mean of their NEAREST closest faces. */
export function rankPeople(
  encoding: number[],
  people: KnownPerson[],
): Ranked[] {
  // Old (128) and new (512) engine measures live side by side during the rescan; never compare across.
  return people
    .map((p) => ({
      personName: p.personName,
      refs: p.encodings.filter((r) => r.length === encoding.length),
    }))
    .filter((p) => p.refs.length > 0)
    .map((p) => ({
      personName: p.personName,
      distance: nearestMean(encoding, p.refs),
    }))
    .sort((a, b) => a.distance - b.distance);
}

/** The named person this face clearly belongs to, if any. */
export function matchPerson(
  encoding: number[],
  people: KnownPerson[],
): string | undefined {
  return decideMatch(rankPeople(encoding, people), encoding);
}

/** matchPerson's rule on an already ranked list: close enough, and clearly closer than the next one. */
export function decideMatch(
  ranked: Ranked[],
  encoding: number[],
): string | undefined {
  const [best, second] = ranked;
  if (!best || best.distance >= limitsFor(encoding).match) return undefined;
  if (second && second.distance / best.distance < MATCH_RATIO) return undefined;
  return best.personName;
}

/** One row of kernel.ts nearestMeans (a distance per person, same order as `names`) as rankPeople returns it. */
export function rankFromMeans(
  row: ArrayLike<number>,
  names: string[],
): Ranked[] {
  return names
    .map((personName, p) => ({ personName, distance: row[p] }))
    .filter((r) => Number.isFinite(r.distance))
    .sort((a, b) => a.distance - b.distance);
}

export interface NamedFace {
  id: string;
  photoId: string;
  personName: string;
  encoding: number[];
}

/**
 * Who this named face looks more like than its own name, judged against everyone's faces in
 * other photos (the same photo would let a face vouch for itself). Undefined when the name holds.
 */
export function betterName(
  face: NamedFace,
  named: NamedFace[],
): string | undefined {
  const byPerson = new Map<string, number[][]>();
  for (const o of named) {
    if (o.photoId === face.photoId) continue;
    const refs = byPerson.get(o.personName) ?? [];
    refs.push(o.encoding);
    byPerson.set(o.personName, refs);
  }
  const [top] = rankPeople(
    face.encoding,
    [...byPerson].map(([personName, encodings]) => ({ personName, encodings })),
  );
  if (!top || top.personName === face.personName) return undefined;
  return top.distance < limitsFor(face.encoding).suggest
    ? top.personName
    : undefined;
}

/** Runs fn over every item, letting other requests through every few milliseconds. */
export async function mapYielding<T, R>(
  items: T[],
  fn: (item: T) => R,
): Promise<R[]> {
  const out: R[] = [];
  let last = Date.now();
  for (const item of items) {
    out.push(fn(item));
    if (Date.now() - last > 15) {
      await new Promise((resolve) => setImmediate(resolve));
      last = Date.now();
    }
  }
  return out;
}
