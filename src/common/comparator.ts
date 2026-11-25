/** Total-order comparator: negative if a < b, positive if a > b, zero if equivalent. */
export type Comparator<T> = (a: T, b: T) => number;

/** Natural ordering of numbers (NaN must be excluded by the caller). */
export const numberComparator: Comparator<number> = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Natural ordering of bigints. */
export const bigintComparator: Comparator<bigint> = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Lexicographic ordering of strings by UTF-16 code units (JavaScript `<`). */
export const stringComparator: Comparator<string> = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
