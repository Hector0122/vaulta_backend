// "¿Quién es?": unnamed faces grouped by who they look like, so one name covers a whole group.
import { Worker } from 'worker_threads';

/**
 * ArcFace distance under which two faces join a group. Calibrated on 4,150 named faces of the real
 * library (18 dic 2026): 76% end up grouped, 1.6% in a group of someone else (mostly faces misnamed
 * in the base). Looser limits chain different people together: 0.9 → 3.8%, 1.1 → 11.8%.
 */
export const GROUP_LIMIT = 0.8;
/** Smaller groups are left to "Por revisar". */
export const MIN_GROUP = 3;

/**
 * Single-link groups over unit vectors (n × dim, row by row in x): faces closer than `limit` join,
 * two faces of the same photo never link directly. Returns each face's group root.
 * Self-contained on purpose: it is also run as source inside a worker (linkInWorker).
 */
export function linkFaces(
  x: Float32Array,
  photo: Int32Array,
  dim: number,
  limit: number,
): Int32Array {
  const n = photo.length;
  const minCos = 1 - (limit * limit) / 2; // |a-b|² = 2 - 2·cos for unit vectors
  const parent = new Int32Array(n);
  for (let i = 0; i < n; i++) parent[i] = i;
  const find = (v: number): number => {
    while (parent[v] !== v) v = parent[v] = parent[parent[v]];
    return v;
  };
  for (let i = 0; i < n; i++) {
    const a = i * dim;
    for (let j = i + 1; j < n; j++) {
      const b = j * dim;
      let s0 = 0,
        s1 = 0,
        s2 = 0,
        s3 = 0;
      for (let k = 0; k < dim; k += 4) {
        s0 += x[a + k] * x[b + k];
        s1 += x[a + k + 1] * x[b + k + 1];
        s2 += x[a + k + 2] * x[b + k + 2];
        s3 += x[a + k + 3] * x[b + k + 3];
      }
      if (s0 + s1 + s2 + s3 > minCos && photo[i] !== photo[j])
        parent[find(i)] = find(j);
    }
  }
  for (let i = 0; i < n; i++) parent[i] = find(i);
  return parent;
}

/**
 * linkFaces off the main thread: 21k faces take ~100 s of CPU and the API must keep answering.
 * shortcut: one worker, all pairs compared; split rows over several workers if libraries grow past ~40k faces.
 */
export function linkInWorker(
  x: Float32Array,
  photo: Int32Array,
  dim: number,
  limit: number,
): Promise<Int32Array> {
  const worker = new Worker(
    `const { parentPort, workerData: w } = require('worker_threads');
     const linkFaces = ${linkFaces.toString()};
     const roots = linkFaces(w.x, w.photo, w.dim, w.limit);
     parentPort.postMessage(roots, [roots.buffer]);`,
    { eval: true, workerData: { x, photo, dim, limit } },
  );
  return new Promise((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', (code) => {
      if (code !== 0) reject(new Error(`grouping worker exited with ${code}`));
    });
  });
}

/** Face ids per group (MIN_GROUP or more), biggest first. */
export function groupsFromRoots(ids: string[], roots: Int32Array): string[][] {
  const byRoot = new Map<number, string[]>();
  roots.forEach((r, i) => {
    const g = byRoot.get(r) ?? [];
    g.push(ids[i]);
    byRoot.set(r, g);
  });
  return [...byRoot.values()]
    .filter((g) => g.length >= MIN_GROUP)
    .sort((a, b) => b.length - a.length);
}

/** Mean of some of the group's faces, back to unit length: one face that stands for the group. */
export function centroid(encodings: number[][]): number[] {
  const sum = new Array<number>(encodings[0].length).fill(0);
  for (const e of encodings) e.forEach((v, k) => (sum[k] += v));
  const norm = Math.hypot(...sum) || 1;
  return sum.map((v) => v / norm);
}
