// Heavy face math, written to run inside a worker so the API keeps answering while it works.
import { Worker } from 'worker_threads';

/**
 * Runs a self-contained function (no imports, no outer variables: it is sent as source) in a
 * worker thread. Typed arrays on a SharedArrayBuffer are shared, others are copied.
 */
export function inWorker<A extends unknown[], R>(
  fn: (...args: A) => R,
  ...args: A
): Promise<R> {
  const worker = new Worker(
    `const { parentPort, workerData } = require('worker_threads');
     const fn = ${fn.toString()};
     parentPort.postMessage(fn(...workerData));`,
    { eval: true, workerData: args },
  );
  return new Promise((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', (code) => {
      if (code !== 0) reject(new Error(`face worker exited with ${code}`));
    });
  });
}

/**
 * For every query face and every person: the mean distance to that person's `k` closest faces
 * (the same measure as match.ts nearestMean), Infinity when the person has no face to compare.
 * Rows of `dim` numbers; a ref in the same photo as the query is skipped when both photo
 * numbers are >= 0 (a face must not vouch for itself). Returns queries × people, row by row.
 * Self-contained on purpose: it is sent to a worker as source (inWorker).
 */
export function nearestMeans(
  q: Float32Array,
  qPhoto: Int32Array,
  refs: Float32Array,
  refPerson: Int32Array,
  refPhoto: Int32Array,
  people: number,
  dim: number,
  k: number,
): Float32Array {
  const nq = qPhoto.length;
  const nr = refPerson.length;
  const refNorm = new Float64Array(nr);
  for (let r = 0; r < nr; r++) {
    let s = 0;
    for (let d = 0; d < dim; d++) s += refs[r * dim + d] * refs[r * dim + d];
    refNorm[r] = s;
  }
  const out = new Float32Array(nq * people);
  const best = new Float64Array(people * k); // the k smallest squared distances, ascending
  const count = new Int32Array(people);
  for (let i = 0; i < nq; i++) {
    count.fill(0);
    const a = i * dim;
    let qNorm = 0;
    for (let d = 0; d < dim; d++) qNorm += q[a + d] * q[a + d];
    for (let r = 0; r < nr; r++) {
      if (qPhoto[i] >= 0 && qPhoto[i] === refPhoto[r]) continue;
      const b = r * dim;
      let s0 = 0,
        s1 = 0,
        s2 = 0,
        s3 = 0;
      let d = 0;
      for (; d + 3 < dim; d += 4) {
        s0 += q[a + d] * refs[b + d];
        s1 += q[a + d + 1] * refs[b + d + 1];
        s2 += q[a + d + 2] * refs[b + d + 2];
        s3 += q[a + d + 3] * refs[b + d + 3];
      }
      for (; d < dim; d++) s0 += q[a + d] * refs[b + d];
      let dist2 = qNorm + refNorm[r] - 2 * (s0 + s1 + s2 + s3);
      if (dist2 < 0) dist2 = 0;
      const p = refPerson[r];
      const base = p * k;
      let j: number;
      if (count[p] < k) j = count[p]++;
      else if (dist2 < best[base + k - 1]) j = k - 1;
      else continue;
      while (j > 0 && best[base + j - 1] > dist2) {
        best[base + j] = best[base + j - 1];
        j--;
      }
      best[base + j] = dist2;
    }
    for (let p = 0; p < people; p++) {
      if (count[p] === 0) {
        out[i * people + p] = Infinity;
        continue;
      }
      let sum = 0;
      for (let j = 0; j < count[p]; j++) sum += Math.sqrt(best[p * k + j]);
      out[i * people + p] = sum / count[p];
    }
  }
  return out;
}

/** Rows of `dim` numbers in a buffer the workers share instead of copying. */
export function shared(rows: number[][], dim: number): Float32Array {
  const out = new Float32Array(new SharedArrayBuffer(rows.length * dim * 4));
  rows.forEach((r, i) => out.set(r, i * dim));
  return out;
}
