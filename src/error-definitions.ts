/** Thrown when serialized input is truncated or malformed. */
export class SketchFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SketchFormatError';
  }
}

export function isSketchFormatError(error: unknown): error is SketchFormatError {
  return error instanceof SketchFormatError;
}
