import type {
  TmsNdrEvent,
  TmsNdrPage,
  TmsPincodeResponse,
  TmsShipmentResponse,
  TmsWriteAction,
} from '@/core/types';

export interface FakeTenantData {
  ndrs: TmsNdrEvent[];
  shipments: Map<string, TmsShipmentResponse>;
  idempotencyResponses: Map<string, unknown>;
  appliedWrites: Array<{
    awb: string;
    action: TmsWriteAction;
    body: unknown;
    idempotencyKey: string | null;
  }>;
}

export interface FakeTmsFault {
  kind: '429' | '500' | 'lost_after_apply' | 'network_before_apply';
  retryAfterSeconds?: number;
  /** Optional method/path substring match. */
  matchPath?: string;
}

/**
 * In-memory fake TMS implementing the exact response shapes observed on the live sandbox:
 * - GET /v1/ndr?status=open&page=N&per_page=M
 * - GET /v1/shipments/{awb}
 * - GET /v1/pincodes/{pincode}
 * - POST /v1/shipments/{awb}/{action} with Idempotency-Key deduplication
 */
export class FakeTms {
  private readonly tenants = new Map<string, FakeTenantData>();
  private readonly serviceablePincodes = new Set<string>(['560038', '400013', '110016', '411021']);
  private readonly faults: FakeTmsFault[] = [];
  readonly requestLog: Array<{ apiKey: string; method: string; path: string; idempotencyKey: string | null }> = [];

  seedTenant(apiKey: string, ndrs: TmsNdrEvent[]): FakeTenantData {
    const shipments = new Map<string, TmsShipmentResponse>();
    for (const ndr of ndrs) {
      shipments.set(ndr.awb, {
        awb: ndr.awb,
        brand: ndr.brand,
        status: 'NDR',
        payment_mode: ndr.payment_mode,
        cod_amount: ndr.cod_amount,
        address: { ...ndr.address },
        next_attempt: null,
        opted_out: false,
        timeline: [
          {
            at: ndr.attempted_at,
            event: 'DELIVERY_FAILED',
            detail: ndr.reason_code,
          },
        ],
      });
    }
    const data: FakeTenantData = {
      ndrs: ndrs.map((n) => structuredClone(n)),
      shipments,
      idempotencyResponses: new Map(),
      appliedWrites: [],
    };
    this.tenants.set(apiKey, data);
    return data;
  }

  getTenant(apiKey: string): FakeTenantData {
    const t = this.tenants.get(apiKey);
    if (!t) throw new Error('FakeTms: unknown API key');
    return t;
  }

  queueFault(fault: FakeTmsFault): void {
    this.faults.push(fault);
  }

  addServiceablePincode(pincode: string): void {
    this.serviceablePincodes.add(pincode);
  }

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input.toString());
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const auth = headers.get('authorization') ?? '';
    const apiKey = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const idempotencyKey = headers.get('idempotency-key');

    this.requestLog.push({ apiKey, method, path: url.pathname + url.search, idempotencyKey });

    const tenant = this.tenants.get(apiKey);
    if (!tenant) {
      return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
    }

    // Check queued fault matching this request.
    const faultIndex = this.faults.findIndex(
      (f) => !f.matchPath || (url.pathname + url.search).includes(f.matchPath),
    );
    const fault = faultIndex >= 0 ? this.faults.splice(faultIndex, 1)[0] : null;

    if (fault?.kind === '429') {
      return new Response(JSON.stringify({ error: 'rate_limited' }), {
        status: 429,
        headers: {
          'Content-Type': 'application/json',
          'Retry-After': String(fault.retryAfterSeconds ?? 1),
        },
      });
    }
    if (fault?.kind === '500') {
      return new Response(JSON.stringify({ error: 'internal_error' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (fault?.kind === 'network_before_apply') {
      throw new TypeError('Simulated socket hang up before apply');
    }

    // GET /v1/ndr
    if (method === 'GET' && url.pathname === '/v1/ndr') {
      const awbFilter = url.searchParams.get('awb');
      const page = Number(url.searchParams.get('page') ?? '1');
      const perPage = Number(url.searchParams.get('per_page') ?? '50');
      const filtered = awbFilter
        ? tenant.ndrs.filter((n) => n.awb === awbFilter)
        : tenant.ndrs;
      const start = (page - 1) * perPage;
      const slice = filtered.slice(start, start + perPage);
      const nextPage = start + perPage < filtered.length ? page + 1 : null;
      const body: TmsNdrPage = {
        data: slice,
        page,
        per_page: perPage,
        total: filtered.length,
        next_page: nextPage,
      };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // GET /v1/pincodes/{pincode}
    const pinMatch = /^\/v1\/pincodes\/([^/]+)$/.exec(url.pathname);
    if (method === 'GET' && pinMatch) {
      const pincode = decodeURIComponent(pinMatch[1]);
      const valid = /^[1-9]\d{5}$/.test(pincode);
      const serviceable = valid && this.serviceablePincodes.has(pincode);
      const body: TmsPincodeResponse = { pincode, valid, serviceable };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // GET /v1/shipments/{awb}
    const shipMatch = /^\/v1\/shipments\/([^/]+)$/.exec(url.pathname);
    if (method === 'GET' && shipMatch) {
      const awb = decodeURIComponent(shipMatch[1]);
      const shipment = tenant.shipments.get(awb);
      if (!shipment) {
        return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
      }
      return new Response(JSON.stringify(shipment), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // POST /v1/shipments/{awb}/{action}
    const writeMatch = /^\/v1\/shipments\/([^/]+)\/(reattempt|address|payment-mode|rto|opt-out)$/.exec(
      url.pathname,
    );
    if (method === 'POST' && writeMatch) {
      const awb = decodeURIComponent(writeMatch[1]);
      const action = writeMatch[2] as TmsWriteAction;
      const shipment = tenant.shipments.get(awb);
      if (!shipment) {
        return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
      }

      if (idempotencyKey && tenant.idempotencyResponses.has(idempotencyKey)) {
        const cached = tenant.idempotencyResponses.get(idempotencyKey);
        return new Response(JSON.stringify(cached), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      const payload = init?.body ? JSON.parse(String(init.body)) : {};

      // Apply mutation to fake shipment state.
      if (action === 'reattempt') {
        shipment.next_attempt = { date: payload.date, slot: payload.slot, note: payload.note };
        shipment.status = 'REATTEMPT_SCHEDULED';
      } else if (action === 'address') {
        shipment.address = {
          line1: payload.line1,
          city: payload.city,
          pincode: payload.pincode,
        };
      } else if (action === 'payment-mode') {
        shipment.payment_mode = 'PREPAID';
      } else if (action === 'rto') {
        shipment.status = 'RTO_INITIATED';
      } else if (action === 'opt-out') {
        shipment.opted_out = true;
      }

      shipment.timeline.push({
        at: new Date().toISOString(),
        event: action.toUpperCase(),
        detail: JSON.stringify(payload),
      });

      const responseBody = { ok: true, awb, action };
      tenant.appliedWrites.push({ awb, action, body: payload, idempotencyKey });
      if (idempotencyKey) {
        tenant.idempotencyResponses.set(idempotencyKey, responseBody);
      }

      // Simulate lost write response AFTER server already applied the change.
      if (fault?.kind === 'lost_after_apply') {
        throw new TypeError('Simulated connection reset after write applied');
      }

      return new Response(JSON.stringify(responseBody), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
  };
}
