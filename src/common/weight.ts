/** Adds weights while keeping their total representable by the sketch. @internal */
export function checkedWeightSum(a: number, b: number, integer = false): number {
  const sum = a + b;
  if (integer ? !Number.isSafeInteger(sum) : !Number.isFinite(sum)) {
    throw new RangeError(
      integer
        ? 'Total weight exceeds the safe integer range'
        : 'Total weight exceeds the finite number range',
    );
  }
  return sum;
}
