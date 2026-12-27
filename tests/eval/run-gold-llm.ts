import fs from 'node:fs';
import { getLlmStats, resetLlmStats } from '@/agent/classifier';
import { FakeTms } from '../fake-tms';
import { AgentEvalClient } from './agent-eval-client';
import { buildSyntheticNdr, findPiiLeaks, formatEvalSummary, loadEvalSamples, runEvalSuite } from './harness';
import type { PromptLogCapture } from './types';

const GAP_MS = 4_000;
const REPORT_PATH = '/tmp/opencode/gold-eval-report.json';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createThrottledFetch(gapMs: number): typeof fetch {
  const realFetch = globalThis.fetch.bind(globalThis);
  let nextAt = 0;
  return async (input, init) => {
    const now = Date.now();
    const wait = Math.max(0, nextAt - now);
    nextAt = Math.max(nextAt, now) + gapMs;
    if (wait > 0) await sleep(wait);
    let res = await realFetch(input, init);
    if (res.status === 429 || res.status >= 500) {
      const retryAfter = Number(res.headers.get('retry-after'));
      const backoffMs =
        Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(15_000, Math.ceil(retryAfter * 1000)) : 4_000;
      await sleep(backoffMs);
      nextAt = Date.now() + gapMs;
      res = await realFetch(input, init);
    }
    return res;
  };
}

function countTokenHits(strings: string[], tokens: string[]): number {
  return findPiiLeaks(strings, tokens).length;
}

async function main() {
  if (!process.env.LLM_API_KEY && !process.env.OPENAI_API_KEY) {
    console.error('LLM key is not set. Refusing to guess writes.');
    process.exit(1);
  }
  process.env.LLM_TIMEOUT_MS = process.env.LLM_TIMEOUT_MS ?? '45000';
  process.env.LLM_MAX_WAIT_MS = process.env.LLM_MAX_WAIT_MS ?? '50000';

  const capture: PromptLogCapture = { source: 'agent_hook', prompts: [], logs: [] };
  resetLlmStats();
  const samples = loadEvalSamples();
  const fakeTms = new FakeTms();
  const client = new AgentEvalClient(fakeTms, {
    capture,
    sleep: async () => {},
    fetchImpl: createThrottledFetch(GAP_MS),
  });

  let started = 0;
  const startConversation = client.startConversation.bind(client);
  client.startConversation = async (input) => {
    started += 1;
    if (started === 1 || started % 25 === 0) {
      console.log(`progress ${started}/${samples.length}`);
    }
    return startConversation(input);
  };

  await sleep(10_000);
  const summary = await runEvalSuite({
    samples,
    client,
    fakeTms,
    apiKey: 'gold_llm_key',
  });
  const stats = getLlmStats();
  const captured = [...capture.prompts, ...capture.logs];
  const nameTokens: string[] = [];
  const phoneTokens: string[] = [];
  const addressTokens: string[] = [];
  samples.forEach((sample, index) => {
    const ndr = buildSyntheticNdr(sample, index);
    if (ndr.customer.name.trim().length >= 4) nameTokens.push(ndr.customer.name);
    if (ndr.customer.phone.trim().length >= 10) phoneTokens.push(ndr.customer.phone);
    if (ndr.address.line1.trim().length >= 6) addressTokens.push(ndr.address.line1);
    if (sample.gold.line1 && sample.gold.line1.trim().length >= 8) addressTokens.push(sample.gold.line1);
    if (sample.gold.landmark && sample.gold.landmark.trim().length >= 6) addressTokens.push(sample.gold.landmark);
    for (const token of sample.pii_tokens ?? []) {
      if (/\d{10}/.test(token)) phoneTokens.push(token);
      else if (token.length >= 8) addressTokens.push(token);
      else if (token.length >= 4) nameTokens.push(token);
    }
  });

  const phoneRe = /(?<![A-Za-z0-9])(?:\+?91[\s-]?)?[6-9]\d{9}(?![A-Za-z0-9])/;
  const phoneLeakCount = captured.filter((line) => phoneRe.test(line)).length;
  const nameLeakCount = countTokenHits(captured, nameTokens);
  const addressLeakCount = countTokenHits(captured, addressTokens);
  const rescuedPassed =
    (summary.byAction.reattempt?.passed ?? 0) +
    (summary.byAction.address_update?.passed ?? 0) +
    (summary.byAction.prepaid?.passed ?? 0);

  const report = {
    label: summary.label,
    total: summary.total,
    passed: summary.passed,
    failed: summary.failed,
    byAction: summary.byAction,
    byLanguage: summary.byLanguage,
    llmCalls: stats.calls,
    fallbackCount: stats.fallbacks,
    costInr: stats.costInr,
    rescuedPassed,
    costPerRescuedInr: rescuedPassed > 0 ? Math.round((stats.costInr / rescuedPassed) * 100) / 100 : null,
    promptCount: capture.prompts.length,
    logCount: capture.logs.length,
    phoneLeakCount,
    nameLeakCount,
    addressLeakCount,
    failedIds: summary.results
      .filter((r) => !r.passed)
      .slice(0, 20)
      .map((r) => ({
        id: r.conversationId,
        action: r.goldAction,
        reasons: r.reasons,
      })),
  };

  fs.mkdirSync('/tmp/opencode', { recursive: true });
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));
  console.log(formatEvalSummary(summary));
  console.log(`LLM calls: ${stats.calls}`);
  console.log(`Fallback count: ${stats.fallbacks}`);
  console.log(`Cost INR: ${stats.costInr}`);
  console.log(`Cost per rescued INR: ${report.costPerRescuedInr}`);
  console.log(`PII leaks phones=${phoneLeakCount} names=${nameLeakCount} addresses=${addressLeakCount}`);
  console.log(`Report: ${REPORT_PATH}`);
  if (phoneLeakCount + nameLeakCount + addressLeakCount > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : 'gold eval failed');
  process.exit(1);
});
