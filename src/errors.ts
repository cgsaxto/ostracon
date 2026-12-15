/**
 * Domain error intended to be shown directly to CLI users without a Node stack trace.
 * Unexpected runtime bugs should continue throwing plain Error instances so full
 * stack traces remain visible for debugging.
 */
export class UserFacingError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "UserFacingError";
  }
}
