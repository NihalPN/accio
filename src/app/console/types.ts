import type { ConsoleMetrics } from '@/core/contracts';
import type { ConversationState, MessageSender, TimelineEvent } from '@/core/types';

export interface ConsoleConversationSummary {
  id: string;
  tenantId: string;
  ndrId: string;
  awb: string;
  brand: string | null;
  city: string | null;
  pincode: string | null;
  reasonCode: string;
  attemptNo: number;
  paymentMode: string;
  codAmount: number;
  customerNameMasked: string;
  language: string | null;
  state: ConversationState;
  humanTakeover: boolean;
  reminderSent: boolean;
  outcomeAction: string | null;
  outcomePayload: Record<string, unknown> | null;
  llmCostInr: number;
  messageCount: number;
  lastMessagePreview: string | null;
  lastMessageSender: MessageSender | null;
  optedOut: boolean;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ConsoleMessageDTO {
  id: string;
  sender: MessageSender;
  body: string;
  createdAt: string;
}

export interface ConsoleTimelineEventDTO {
  id: string;
  awb: string;
  ndrId: string | null;
  eventType: string;
  summary: string;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface ConsoleShipmentDTO {
  awb: string;
  brand: string | null;
  paymentMode: string;
  codAmount: number;
  city: string | null;
  pincode: string | null;
  tmsStatus: string | null;
  optedOut: boolean;
  customerNameMasked: string;
  courierRemark: string | null;
  reasonCode: string;
  attemptNo: number;
  attemptedAt: string | null;
}

export interface ConsoleConversationDetail {
  conversation: ConsoleConversationSummary;
  shipment: ConsoleShipmentDTO;
  messages: ConsoleMessageDTO[];
  timeline: ConsoleTimelineEventDTO[];
}

export interface ConsoleMetricsResponse extends ConsoleMetrics {
  contactedPct: number;
  resolvedPct: number;
  totalCostInr: number;
  dataSource: 'postgres' | 'seeded_dev';
}

export interface ConsoleListResponse {
  conversations: ConsoleConversationSummary[];
  dataSource: 'postgres' | 'seeded_dev';
}

export type TimelineEventLike = Omit<TimelineEvent, 'createdAt'> & {
  createdAt: Date | string;
};
