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
    // After an answer this does nothing; without one the caller must not wait forever, whatever the code.
    worker.once('exit', (code) =>
      reject(new Error(`face worker exited with ${code} and no answer`)),
    );
  });
}

/**
 * For every query face and every person: the mean distance to that person's `k` closest faces,
 * Infinity when the person has no face to compare. Same sums in the same order as match.ts
 * nearestMean, on 64-bit numbers, so the distances are the same to the last digit.
 * Rows of `dim` numbers; a ref in the same photo as the query is skipped when both photo
 * numbers are >= 0 (a face must not vouch for itself). Returns queries × people, row by row.
 * Self-contained on purpose: it is sent to a worker as source (inWorker).
 */
export function nearestMeans(
  q: Float64Array,
  qPhoto: Int32Array,
  refs: Float64Array,
  refPerson: Int32Array,
  refPhoto: Int32Array,
  people: number,
  dim: number,
  k: number,
): Float64Array {
  const nq = qPhoto.length;
  const nr = refPerson.length;
  const out = new Float64Array(nq * people);
  const best = new Float64Array(people * k); // the k smallest squared distances, ascending
  const count = new Int32Array(people);
  for (let i = 0; i < nq; i++) {
    count.fill(0);
    const a = i * dim;
    for (let r = 0; r < nr; r++) {
      if (qPhoto[i] >= 0 && qPhoto[i] === refPhoto[r]) continue;
      const p = refPerson[r];
      const base = p * k;
      const limit = count[p] < k ? Infinity : best[base + k - 1];
      const b = r * dim;
      let sum = 0;
      for (let d = 0; d < dim && sum < limit; d++) {
        const diff = q[a + d] - refs[b + d];
        sum += diff * diff;
      }
      if (sum >= limit) continue;
      let j = count[p] < k ? count[p]++ : k - 1;
      while (j > 0 && best[base + j - 1] > sum) {
        best[base + j] = best[base + j - 1];
        j--;
      }
      best[base + j] = sum;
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
export function shared(rows: number[][], dim: number): Float64Array {
  const out = new Float64Array(new SharedArrayBuffer(rows.length * dim * 8));
  rows.forEach((r, i) => out.set(r, i * dim));
  return out;
}
