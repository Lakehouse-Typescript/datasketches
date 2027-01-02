// The ESM chunks and the standalone CommonJS bundle each define this class.
const formatError = Symbol.for('datasketches.SketchFormatError');

/** Thrown when serialized input is truncated or malformed. */
export class SketchFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SketchFormatError';
    Object.defineProperty(this, formatError, { value: true });
  }
}

export function isSketchFormatError(error: unknown): error is SketchFormatError {
  return error instanceof Error && formatError in error && error[formatError] === true;
}
