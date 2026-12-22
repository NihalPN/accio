import { redactApiKey } from '@/core/crypto';
import type {
  TenantContext,
  TmsNdrEvent,
  TmsNdrPage,
  TmsPincodeResponse,
  TmsShipmentResponse,
  TmsWriteAction,
  TmsWritePayload,
} from '@/core/types';
import { TenantRateLimiter, type RequestPriority } from './rate-limiter';

export interface TmsClientOptions {
  baseUrl?: string;
  rateLimiter?: TenantRateLimiter;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Timeout per HTTP request in ms. Defaults to 10_000. */
  timeoutMs?: number;
  /** Max retries for 429, 5xx, and network/timeout errors. Defaults to 4. */
  maxRetries?: number;
  /** Base exponential backoff in ms. Defaults to 250. */
  baseBackoffMs?: number;
  /** Max backoff cap in ms. Defaults to 5_000. */
  maxBackoffMs?: number;
  /** Optional jitter function returning 0..1; defaults to Math.random. */
  random?: () => number;
}

export class TmsApiError extends Error {
  readonly status: number | null;
  readonly retryable: boolean;
  readonly body: unknown;

  constructor(message: string, status: number | null, retryable: boolean, body?: unknown) {
    super(message);
    this.name = 'TmsApiError';
    this.status = status;
    this.retryable = retryable;
    this.body = body;
  }
}

export function parseRetryAfterMs(headerValue: string | null, nowMs: number = Date.now()): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.ceil(seconds * 1000);
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, dateMs - nowMs);
  }
  return null;
}

/**
 * Multi-tenant TMS HTTP client.
 * - Enforces per-tenant 30 req/min rate limit with write > poll priority.
 * - Honours Retry-After on 429.
 * - Retries 5xx and lost/timed-out responses with exponential backoff + jitter.
 * - Reuses the exact same Idempotency-Key across every retry of a write.
 * - Never logs plaintext API keys.
 */
export class TmsClient {
  private readonly baseUrl: string;
  private readonly rateLimiter: TenantRateLimiter;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly random: () => number;

  constructor(options: TmsClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? process.env.TMS_BASE_URL ?? 'https://d2fx6o52qv8n2b.cloudfront.net').replace(
      /\/+$/,
      '',
    );
    this.rateLimiter = options.rateLimiter ?? new TenantRateLimiter();
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.maxRetries = options.maxRetries ?? 4;
    this.baseBackoffMs = options.baseBackoffMs ?? 250;
    this.maxBackoffMs = options.maxBackoffMs ?? 5_000;
    this.random = options.random ?? Math.random;
  }

  getRateLimiter(): TenantRateLimiter {
    return this.rateLimiter;
  }

  async listOpenNdrs(tenant: TenantContext, page = 1, perPage = 50): Promise<TmsNdrPage> {
    const query = new URLSearchParams({
      status: 'open',
      page: String(page),
      per_page: String(perPage),
    });
    return this.requestJson<TmsNdrPage>(tenant, 'GET', `/v1/ndr?${query.toString()}`, {
      priority: 'poll',
    });
  }

  async listNdrsByAwb(tenant: TenantContext, awb: string): Promise<TmsNdrPage> {
    const query = new URLSearchParams({ awb });
    return this.requestJson<TmsNdrPage>(tenant, 'GET', `/v1/ndr?${query.toString()}`, {
      priority: 'write',
    });
  }

  async pollAllOpenNdrs(tenant: TenantContext, perPage = 50): Promise<TmsNdrEvent[]> {
    const events: TmsNdrEvent[] = [];
    let page: number | null = 1;
    while (page !== null) {
      const res = await this.listOpenNdrs(tenant, page, perPage);
      events.push(...res.data);
      page = res.next_page ?? null;
    }
    return events;
  }

  async checkPincode(tenant: TenantContext, pincode: string): Promise<TmsPincodeResponse> {
    return this.requestJson<TmsPincodeResponse>(
      tenant,
      'GET',
      `/v1/pincodes/${encodeURIComponent(pincode)}`,
      { priority: 'write' },
    );
  }

  async getShipment(tenant: TenantContext, awb: string): Promise<TmsShipmentResponse> {
    return this.requestJson<TmsShipmentResponse>(
      tenant,
      'GET',
      `/v1/shipments/${encodeURIComponent(awb)}`,
      { priority: 'write' },
    );
  }

  async writeOutcome(
    tenant: TenantContext,
    awb: string,
    action: TmsWriteAction,
    payload: TmsWritePayload,
    idempotencyKey: string,
  ): Promise<{ status: number; body: unknown }> {
    const path = `/v1/shipments/${encodeURIComponent(awb)}/${action}`;
    const body = await this.requestJson<unknown>(tenant, 'POST', path, {
      priority: 'write',
      body: payload,
      idempotencyKey,
    });
    return { status: 200, body };
  }

  private computeBackoffMs(attempt: number): number {
    const exp = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** attempt);
    const jitter = Math.floor(this.random() * Math.max(1, Math.floor(exp * 0.25)));
    return exp + jitter;
  }

  private async requestJson<T>(
    tenant: TenantContext,
    method: 'GET' | 'POST',
    path: string,
    opts: {
      priority: RequestPriority;
      body?: unknown;
      idempotencyKey?: string;
    },
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const keyHint = redactApiKey(tenant.apiKey);

    let lastError: TmsApiError | null = null;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      await this.rateLimiter.acquire(tenant.tenantId, opts.priority);

      const headers: Record<string, string> = {
        Authorization: `Bearer ${tenant.apiKey}`,
        Accept: 'application/json',
      };
      if (opts.body !== undefined) {
        headers['Content-Type'] = 'application/json';
      }
      if (opts.idempotencyKey) {
        headers['Idempotency-Key'] = opts.idempotencyKey;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);

      try {
        const res = await this.fetchImpl(url, {
          method,
          headers,
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
          signal: controller.signal,
        });
        clearTimeout(timer);

        const text = await res.text();
        let parsed: unknown = null;
        if (text) {
          try {
            parsed = JSON.parse(text);
          } catch {
            parsed = text;
          }
        }

        if (res.ok) {
          return parsed as T;
        }

        if (res.status === 429) {
          const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after')) ?? this.computeBackoffMs(attempt);
          this.rateLimiter.pauseFor(tenant.tenantId, retryAfterMs);
          lastError = new TmsApiError(
            `TMS 429 rate limited for tenant=${tenant.tenantId} ${keyHint} on ${method} ${path}`,
            429,
            true,
            parsed,
          );
          if (attempt < this.maxRetries) {
            await this.sleep(retryAfterMs);
            continue;
          }
          throw lastError;
        }

        if (res.status >= 500) {
          lastError = new TmsApiError(
            `TMS ${res.status} server error for tenant=${tenant.tenantId} ${keyHint} on ${method} ${path}`,
            res.status,
            true,
            parsed,
          );
          if (attempt < this.maxRetries) {
            await this.sleep(this.computeBackoffMs(attempt));
            continue;
          }
          throw lastError;
        }

        // Non-retryable 4xx error
        throw new TmsApiError(
          `TMS ${res.status} client error for tenant=${tenant.tenantId} ${keyHint} on ${method} ${path}`,
          res.status,
          false,
          parsed,
        );
      } catch (err) {
        clearTimeout(timer);
        if (err instanceof TmsApiError && !err.retryable) {
          throw err;
        }
        if (err instanceof TmsApiError && err.status !== null) {
          throw err;
        }
        const reason = err instanceof Error ? err.message : String(err);
        lastError = new TmsApiError(
          `TMS network/timeout error for tenant=${tenant.tenantId} ${keyHint} on ${method} ${path}: ${reason}`,
          null,
          true,
        );
        if (attempt < this.maxRetries) {
          await this.sleep(this.computeBackoffMs(attempt));
          continue;
        }
        throw lastError;
      }
    }

    throw lastError ?? new TmsApiError(`TMS request failed on ${method} ${path}`, null, false);
  }
}
