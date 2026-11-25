/**
 * Hash table growth factor used by Theta, Tuple and other sketches:
 * the table grows by 2^resizeFactor each time it fills (X1 = start at full size).
 */
export const ResizeFactor = {
  X1: 0,
  X2: 1,
  X4: 2,
  X8: 3,
} as const;

/** One of {@link ResizeFactor}'s values (the log2 of the growth multiple). */
export type ResizeFactor = (typeof ResizeFactor)[keyof typeof ResizeFactor];
