'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import type {
  ConsoleConversationDetail,
  ConsoleConversationSummary,
  ConsoleListResponse,
  ConsoleMetricsResponse,
} from '@/app/console/types';
import { MetricsBar } from '@/app/console/components/MetricsBar';
import { ConversationList, type ConsoleFilters } from '@/app/console/components/ConversationList';
import { ConversationDetail } from '@/app/console/components/ConversationDetail';

const POLL_INTERVAL_MS = 10_000;

export function ConsoleApp() {
  const router = useRouter();
  const [filters, setFilters] = useState<ConsoleFilters>({
    state: '',
    reasonCode: '',
    language: '',
    humanTakeover: '',
    awb: '',
  });
  const [metrics, setMetrics] = useState<ConsoleMetricsResponse | null>(null);
  const [conversations, setConversations] = useState<ConsoleConversationSummary[]>([]);
  const [dataSource, setDataSource] = useState<'postgres' | 'seeded_dev' | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ConsoleConversationDetail | null>(null);
  const [loadingList, setLoadingList] = useState(true);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [actionPending, setActionPending] = useState(false);
  const [startingDemo, setStartingDemo] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const selectedIdRef = useRef<string | null>(null);

  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  const handleUnauthorized = useCallback(() => {
    router.replace('/console/login');
    router.refresh();
  }, [router]);

  const fetchMetrics = useCallback(async () => {
    const res = await fetch('/api/console/metrics', { cache: 'no-store' });
    if (res.status === 401) {
      handleUnauthorized();
      return;
    }
    const data = (await res.json()) as ConsoleMetricsResponse & { error?: string };
    if (!res.ok) {
      throw new Error(data.error ?? 'Failed to load metrics');
    }
    setMetrics(data);
    setDataSource(data.dataSource);
  }, [handleUnauthorized]);

  const fetchList = useCallback(async () => {
    const params = new URLSearchParams();
    if (filters.state) params.set('state', filters.state);
    if (filters.reasonCode) params.set('reasonCode', filters.reasonCode);
    if (filters.language) params.set('language', filters.language);
    if (filters.humanTakeover) params.set('humanTakeover', filters.humanTakeover);
    if (filters.awb.trim()) params.set('awb', filters.awb.trim());

    const query = params.toString();
    const res = await fetch(`/api/console/conversations${query ? `?${query}` : ''}`, {
      cache: 'no-store',
    });
    if (res.status === 401) {
      handleUnauthorized();
      return;
    }
    const data = (await res.json()) as ConsoleListResponse & { error?: string };
    if (!res.ok) {
      throw new Error(data.error ?? 'Failed to load conversations');
    }
    setConversations(data.conversations);
    setDataSource(data.dataSource);

    if (!selectedIdRef.current && data.conversations.length > 0) {
      setSelectedId(data.conversations[0].id);
    }
  }, [filters, handleUnauthorized]);

  const fetchDetail = useCallback(
    async (id: string) => {
      setLoadingDetail(true);
      try {
        const res = await fetch(`/api/console/conversations/${encodeURIComponent(id)}`, {
          cache: 'no-store',
        });
        if (res.status === 401) {
          handleUnauthorized();
          return;
        }
        const data = (await res.json()) as ConsoleConversationDetail & { error?: string };
        if (!res.ok) {
          throw new Error(data.error ?? 'Failed to load conversation');
        }
        if (selectedIdRef.current === id) {
          setDetail(data);
        }
      } catch (err) {
        setActionError(err instanceof Error ? err.message : 'Failed to load conversation');
      } finally {
        setLoadingDetail(false);
      }
    },
    [handleUnauthorized],
  );

  const refreshAll = useCallback(async () => {
    setLoadingList(true);
    setGlobalError(null);
    try {
      await Promise.all([fetchMetrics(), fetchList()]);
      if (selectedIdRef.current) {
        await fetchDetail(selectedIdRef.current);
      }
      setLastUpdated(new Date());
    } catch (err) {
      setGlobalError(err instanceof Error ? err.message : 'Unable to refresh console data');
    } finally {
      setLoadingList(false);
    }
  }, [fetchDetail, fetchList, fetchMetrics]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  useEffect(() => {
    if (selectedId) {
      setActionError(null);
      void fetchDetail(selectedId);
    } else {
      setDetail(null);
    }
  }, [selectedId, fetchDetail]);

  useEffect(() => {
    if (!autoRefresh) return;
    const timer = window.setInterval(() => {
      void refreshAll();
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [autoRefresh, refreshAll]);

  async function handleToggleTakeover(conversationId: string, enabled: boolean) {
    setActionPending(true);
    setActionError(null);
    try {
      const res = await fetch(
        `/api/console/conversations/${encodeURIComponent(conversationId)}/takeover`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled }),
        },
      );
      if (res.status === 401) {
        handleUnauthorized();
        return;
      }
      const data = (await res.json()) as ConsoleConversationDetail & { error?: string };
      if (!res.ok) {
        throw new Error(data.error ?? 'Failed to update takeover status');
      }
      setDetail(data);
      await Promise.all([fetchMetrics(), fetchList()]);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to update takeover status');
    } finally {
      setActionPending(false);
    }
  }

  async function handleSendReply(conversationId: string, body: string): Promise<boolean> {
    setActionPending(true);
    setActionError(null);
    try {
      const res = await fetch(
        `/api/console/conversations/${encodeURIComponent(conversationId)}/reply`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ body }),
        },
      );
      if (res.status === 401) {
        handleUnauthorized();
        return false;
      }
      const data = (await res.json()) as ConsoleConversationDetail & { error?: string };
      if (!res.ok) {
        throw new Error(data.error ?? 'Failed to send reply');
      }
      setDetail(data);
      await Promise.all([fetchMetrics(), fetchList()]);
      return true;
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to send reply');
      return false;
    } finally {
      setActionPending(false);
    }
  }

  async function handleStartDemoChat() {
    setStartingDemo(true);
    setGlobalError(null);
    try {
      const res = await fetch('/api/console/demo-chat', { method: 'POST' });
      if (res.status === 401) {
        handleUnauthorized();
        return;
      }
      const data = (await res.json()) as {
        conversation_id?: string;
        chat_url?: string;
        error?: string;
      };
      if (!res.ok || !data.chat_url) {
        setGlobalError(data.error ?? 'Failed to start demo chat');
        return;
      }
      if (data.conversation_id) {
        setSelectedId(data.conversation_id);
      }
      await refreshAll();
      const popup = window.open(data.chat_url, '_blank', 'noopener,noreferrer');
      if (!popup) {
        router.push(data.chat_url);
      }
    } catch {
      setGlobalError('Network error while starting demo chat');
    } finally {
      setStartingDemo(false);
    }
  }

  async function handleLogout() {
    await fetch('/api/console/auth/logout', { method: 'POST' });
    router.replace('/console/login');
    router.refresh();
  }

  return (
    <>
      <header className="ops-header">
        <div className="ops-header-left">
          <span className="login-brand-mark">DN</span>
          <div>
            <h1 className="ops-header-title">Dellivery NDR Rescue · Ops Console</h1>
            <div className="ops-header-sub">
              Live queue, masked transcripts, timeline &amp; takeover
              {lastUpdated ? ` · Updated ${lastUpdated.toLocaleTimeString('en-IN')}` : ''}
            </div>
          </div>
        </div>

        <div className="ops-header-right">
          {dataSource === 'postgres' && (
            <span className="source-pill source-pill-live">● Postgres Live</span>
          )}
          {dataSource === 'seeded_dev' && (
            <span className="source-pill source-pill-dev">● Seeded Dev Data</span>
          )}
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => void handleStartDemoChat()}
            disabled={startingDemo}
          >
            {startingDemo ? 'Starting demo…' : 'Start demo chat'}
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => setAutoRefresh((v) => !v)}
          >
            {autoRefresh ? 'Auto-refresh: ON' : 'Auto-refresh: OFF'}
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void refreshAll()}
            disabled={loadingList}
          >
            Refresh
          </button>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleLogout()}>
            Sign out
          </button>
        </div>
      </header>

      <main className="ops-main">
        {globalError && <div className="alert alert-error">{globalError}</div>}

        <MetricsBar metrics={metrics} loading={loadingList} />

        <div className="workspace-grid">
          <ConversationList
            conversations={conversations}
            selectedId={selectedId}
            onSelect={setSelectedId}
            filters={filters}
            onChangeFilters={setFilters}
            loading={loadingList}
          />
          <ConversationDetail
            detail={detail}
            loading={loadingDetail}
            actionPending={actionPending}
            actionError={actionError}
            onToggleTakeover={handleToggleTakeover}
            onSendReply={handleSendReply}
          />
        </div>
      </main>
    </>
  );
}
