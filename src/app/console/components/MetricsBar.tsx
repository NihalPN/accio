'use client';

import type { ConsoleMetricsResponse } from '@/app/console/types';

interface MetricsBarProps {
  metrics: ConsoleMetricsResponse | null;
  loading: boolean;
}

function formatMinutes(minutes: number | null): string {
  if (minutes === null) return '—';
  if (minutes < 60) return `${Math.round(minutes)}m`;
  const hrs = Math.floor(minutes / 60);
  const mins = Math.round(minutes % 60);
  return `${hrs}h ${mins}m`;
}

function formatInr(amount: number | null): string {
  if (amount === null) return '—';
  return `₹${amount.toFixed(2)}`;
}

export function MetricsBar({ metrics, loading }: MetricsBarProps) {
  const cost = metrics?.costPerRescuedInr ?? null;
  const costTone =
    cost === null ? '' : cost <= 10 ? 'metric-value-ok' : cost <= 15 ? 'metric-value-warn' : 'metric-value-bad';

  const medianMins = metrics?.medianTimeToResolveMinutes ?? null;
  const timeTone =
    medianMins === null ? '' : medianMins <= 120 ? 'metric-value-ok' : 'metric-value-warn';

  return (
    <section className="metrics-grid" aria-label="Operations metrics">
      <div className="metric-card">
        <span className="metric-label">Contacted</span>
        <span className="metric-value">
          {loading && !metrics ? '—' : `${metrics?.contactedPct.toFixed(1) ?? '0.0'}%`}
        </span>
        <span className="metric-sub">
          {metrics ? `${metrics.contactedCount} of ${metrics.totalNdrs} NDRs` : 'Loading…'}
        </span>
      </div>

      <div className="metric-card">
        <span className="metric-label">Resolved</span>
        <span className="metric-value">
          {loading && !metrics ? '—' : `${metrics?.resolvedPct.toFixed(1) ?? '0.0'}%`}
        </span>
        <span className="metric-sub">
          {metrics ? `${metrics.resolvedCount} resolved conversations` : 'Loading…'}
        </span>
      </div>

      <div className="metric-card">
        <span className="metric-label">Rescued</span>
        <span className="metric-value metric-value-ok">
          {loading && !metrics ? '—' : `${metrics?.rescuedPct.toFixed(1) ?? '0.0'}%`}
        </span>
        <span className="metric-sub">
          {metrics ? `${metrics.rescuedCount} saved (reattempt / addr / prepaid)` : 'Loading…'}
        </span>
      </div>

      <div className="metric-card">
        <span className="metric-label">Median Time to Resolve</span>
        <span className={`metric-value ${timeTone}`}>
          {loading && !metrics ? '—' : formatMinutes(medianMins)}
        </span>
        <span className="metric-sub">Target: under 2h</span>
      </div>

      <div className="metric-card">
        <span className="metric-label">Cost per Rescue</span>
        <span className={`metric-value ${costTone}`}>
          {loading && !metrics ? '—' : formatInr(cost)}
        </span>
        <span className="metric-sub">
          Target: ≤ ₹10.00 · Total {metrics ? formatInr(metrics.totalCostInr) : '—'}
        </span>
      </div>
    </section>
  );
}
