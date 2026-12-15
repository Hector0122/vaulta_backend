// Who a face belongs to. A face is compared with the few most similar faces of each named
// person, not with all of them: someone with hundreds of photos (ages, angles, light) is far
// from their own average, so the more photos they had, the less the old average rule matched.

/** Below this, and clearly closer than to anyone else, the face is named without asking. */
export const MATCH_THRESHOLD = 0.45;
const MATCH_RATIO = 1.2;
/** Below this it is only offered to the user (review chips, "buscar más"). */
export const SUGGEST_THRESHOLD = 0.55;
/** How many of a person's closest faces are averaged; more than one so a single wrong name does not spread. */
const NEAREST = 3;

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
  return people
    .filter((p) => p.encodings.length > 0)
    .map((p) => ({
      personName: p.personName,
      distance: nearestMean(encoding, p.encodings),
    }))
    .sort((a, b) => a.distance - b.distance);
}

/** The named person this face clearly belongs to, if any. */
export function matchPerson(
  encoding: number[],
  people: KnownPerson[],
): string | undefined {
  const [best, second] = rankPeople(encoding, people);
  if (!best || best.distance >= MATCH_THRESHOLD) return undefined;
  if (second && second.distance / best.distance < MATCH_RATIO) return undefined;
  return best.personName;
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
