export class NdrNotFoundError extends Error {
  readonly statusCode = 404;

  constructor(awb: string) {
    super(`No open NDR found for AWB ${awb}`);
    this.name = 'NdrNotFoundError';
  }
}

export function evalStartErrorStatus(err: unknown): { status: number; error: string } {
  if (err instanceof NdrNotFoundError) {
    return { status: 404, error: err.message };
  }
  return { status: 500, error: 'Failed to start conversation' };
}
