/*
 * Confidence bounds of the CPC sketch for both the HIP and the ICON estimators.
 * Ported from datasketches-cpp cpc/include/cpc_confidence.hpp (Java: CpcConfidence.java).
 */

import { computeIconEstimate } from './icon-estimator';
import {
  HIP_HIGH_SIDE_DATA,
  HIP_LOW_SIDE_DATA,
  ICON_HIGH_SIDE_DATA,
  ICON_LOW_SIDE_DATA,
} from './estimator-data';

// ln 2.0
const ICON_ERROR_CONSTANT = 0.693147180559945286;
// sqrt((ln 2.0) / 2.0)
const HIP_ERROR_CONSTANT = 0.588705011257737332;

function checkKappa(kappa: number): void {
  if (kappa !== 1 && kappa !== 2 && kappa !== 3) throw new RangeError('kappa must be 1, 2 or 3');
}

/** Lower bound of the ICON estimate (merged sketches). */
export function getIconConfidenceLB(lgK: number, numCoupons: number, kappa: number): number {
  if (numCoupons === 0) return 0.0;
  const k = 2 ** lgK;
  checkKappa(kappa);
  let x = ICON_ERROR_CONSTANT;
  if (lgK <= 14) x = ICON_HIGH_SIDE_DATA[3 * (lgK - 4) + (kappa - 1)]! / 10000.0;
  const rel = x / Math.sqrt(k);
  const eps = kappa * rel;
  const est = computeIconEstimate(lgK, numCoupons);
  let result = est / (1.0 + eps);
  const check = numCoupons;
  if (result < check) result = check;
  return result;
}

/** Upper bound of the ICON estimate (merged sketches). */
export function getIconConfidenceUB(lgK: number, numCoupons: number, kappa: number): number {
  if (numCoupons === 0) return 0.0;
  const k = 2 ** lgK;
  checkKappa(kappa);
  let x = ICON_ERROR_CONSTANT;
  if (lgK <= 14) x = ICON_LOW_SIDE_DATA[3 * (lgK - 4) + (kappa - 1)]! / 10000.0;
  const rel = x / Math.sqrt(k);
  const eps = kappa * rel;
  const est = computeIconEstimate(lgK, numCoupons);
  const result = est / (1.0 - eps);
  return Math.ceil(result); // widening for coverage
}

/** Lower bound of the HIP estimate (sketches that were never merged). */
export function getHipConfidenceLB(
  lgK: number,
  numCoupons: number,
  hipEstAccum: number,
  kappa: number,
): number {
  if (numCoupons === 0) return 0.0;
  const k = 2 ** lgK;
  checkKappa(kappa);
  let x = HIP_ERROR_CONSTANT;
  if (lgK <= 14) x = HIP_HIGH_SIDE_DATA[3 * (lgK - 4) + (kappa - 1)]! / 10000.0;
  const rel = x / Math.sqrt(k);
  const eps = kappa * rel;
  const est = hipEstAccum;
  let result = est / (1.0 + eps);
  const check = numCoupons;
  if (result < check) result = check;
  return result;
}

/** Upper bound of the HIP estimate (sketches that were never merged). */
export function getHipConfidenceUB(
  lgK: number,
  numCoupons: number,
  hipEstAccum: number,
  kappa: number,
): number {
  if (numCoupons === 0) return 0.0;
  const k = 2 ** lgK;
  checkKappa(kappa);
  let x = HIP_ERROR_CONSTANT;
  if (lgK <= 14) x = HIP_LOW_SIDE_DATA[3 * (lgK - 4) + (kappa - 1)]! / 10000.0;
  const rel = x / Math.sqrt(k);
  const eps = kappa * rel;
  const est = hipEstAccum;
  const result = est / (1.0 - eps);
  return Math.ceil(result); // widening for coverage
}
