// One way to turn a caught value into a log line.

/** The message of a caught value, whatever was thrown. */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
