export interface LlmPromptEvent {
  model: string;
  systemPrompt: string;
  userPrompt: string;
  metadata?: Record<string, unknown>;
}

export type SafeLogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogEvent {
  level: SafeLogLevel;
  message: string;
  data?: Record<string, unknown>;
  at: string;
}

export interface TelemetryHooks {
  onLlmPrompt?: (event: LlmPromptEvent) => void;
  onLog?: (event: LogEvent) => void;
}

let activeHooks: TelemetryHooks = {};

/**
 * Registers test/observability hooks to capture every outbound LLM prompt
 * and every masked log line emitted by the agent layer.
 */
export function setTelemetryHooks(hooks: TelemetryHooks): void {
  activeHooks = { ...hooks };
}

export function resetTelemetryHooks(): void {
  activeHooks = {};
}

export function emitLlmPrompt(event: LlmPromptEvent): void {
  if (activeHooks.onLlmPrompt) {
    activeHooks.onLlmPrompt(event);
  }
}

export function emitLog(event: LogEvent): void {
  if (activeHooks.onLog) {
    activeHooks.onLog(event);
  }
}
