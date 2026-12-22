import { NextResponse } from 'next/server';
import {
  ConsoleConflictError,
  ConsoleNotFoundError,
  ConsoleStoreUnavailableError,
} from '@/app/api/console/store';

export function handleConsoleError(err: unknown): NextResponse {
  if (err instanceof ConsoleStoreUnavailableError) {
    return NextResponse.json({ error: err.message }, { status: 503 });
  }
  if (err instanceof ConsoleNotFoundError) {
    return NextResponse.json({ error: err.message }, { status: 404 });
  }
  if (err instanceof ConsoleConflictError) {
    return NextResponse.json({ error: err.message }, { status: 409 });
  }
  // Never log raw PII or secrets.
  console.error('Console API error:', err instanceof Error ? err.message : 'Unknown error');
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
}
