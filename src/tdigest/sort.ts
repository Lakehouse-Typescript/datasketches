/*
 * Stable sort of centroids (parallel mean/weight arrays) by mean, standing in for the
 * `std::stable_sort(..., centroid_cmp())` of the C++ t-Digest. Any stable sort produces the same
 * order, so the result is identical to the C++ library's.
 */

const RUN = 16;

// Two compressed digests contribute at most two sorted runs. Check the actual
// order so buffered updates can use the same path or fall back on a second drop.
function mergeOrderedRuns(
  means: Float64Array,
  weights: Float64Array,
  n: number,
  tmpMeans: Float64Array,
  tmpWeights: Float64Array,
): boolean {
  let mid = 0;
  for (let i = 1; i < n; i++) {
    if (means[i]! < means[i - 1]!) {
      if (mid !== 0) {
        return false;
      }
      mid = i;
    }
  }
  if (mid === 0) {
    return true;
  }

  // Save just the left run. Until it is exhausted the output stays behind
  // the unread right run. On ties the left centroid must come first.
  for (let i = 0; i < mid; i++) {
    tmpMeans[i] = means[i]!;
    tmpWeights[i] = weights[i]!;
  }
  let left = 0;
  let right = mid;
  for (let out = 0; left < mid; out++) {
    if (right < n && means[right]! < tmpMeans[left]!) {
      means[out] = means[right]!;
      weights[out] = weights[right++]!;
    } else {
      means[out] = tmpMeans[left]!;
      weights[out] = tmpWeights[left++]!;
    }
  }
  return true;
}

/**
 * Sorts `means[0, n)` ascending (comparing with `<`), permuting `weights` alongside, keeping the
 * original order of equal means. `tmpMeans` / `tmpWeights` are scratch arrays of length >= n.
 * @internal
 */
export function stableSortByMean(
  means: Float64Array,
  weights: Float64Array,
  n: number,
  tmpMeans: Float64Array,
  tmpWeights: Float64Array,
): void {
  if (n > RUN && mergeOrderedRuns(means, weights, n, tmpMeans, tmpWeights)) {
    return;
  }
  // insertion sort of short runs (stable: only strictly smaller items move left)
  for (let lo = 0; lo < n; lo += RUN) {
    const hi = Math.min(lo + RUN, n);
    for (let i = lo + 1; i < hi; i++) {
      const m = means[i]!;
      if (!(m < means[i - 1]!)) {
        continue;
      }
      const w = weights[i]!;
      let j = i - 1;
      while (j >= lo && m < means[j]!) {
        means[j + 1] = means[j]!;
        weights[j + 1] = weights[j]!;
        j--;
      }
      means[j + 1] = m;
      weights[j + 1] = w;
    }
  }
  if (n <= RUN) {
    return;
  }
  // bottom-up merges, alternating between the arrays and the scratch
  let srcM = means;
  let srcW = weights;
  let dstM = tmpMeans;
  let dstW = tmpWeights;
  for (let width = RUN; width < n; width *= 2) {
    for (let lo = 0; lo < n; lo += 2 * width) {
      const mid = Math.min(lo + width, n);
      const hi = Math.min(lo + 2 * width, n);
      let i = lo;
      let j = mid;
      let o = lo;
      if (mid >= hi || !(srcM[mid]! < srcM[mid - 1]!)) {
        // already in order: copy
        for (; o < hi; o++) {
          dstM[o] = srcM[o]!;
          dstW[o] = srcW[o]!;
        }
        continue;
      }
      while (i < mid && j < hi) {
        // take from the right run only if strictly smaller: stable
        if (srcM[j]! < srcM[i]!) {
          dstM[o] = srcM[j]!;
          dstW[o++] = srcW[j++]!;
        } else {
          dstM[o] = srcM[i]!;
          dstW[o++] = srcW[i++]!;
        }
      }
      while (i < mid) {
        dstM[o] = srcM[i]!;
        dstW[o++] = srcW[i++]!;
      }
      while (j < hi) {
        dstM[o] = srcM[j]!;
        dstW[o++] = srcW[j++]!;
      }
    }
    const tm = srcM;
    const tw = srcW;
    srcM = dstM;
    srcW = dstW;
    dstM = tm;
    dstW = tw;
  }
  if (srcM !== means) {
    means.set(srcM.subarray(0, n));
    weights.set(srcW.subarray(0, n));
  }
}
