import { getAgentRuntime } from './db-store';
import { ConversationAgent } from './runner';

export function createConversationAgent(): ConversationAgent {
  const runtime = getAgentRuntime();
  return new ConversationAgent({
    conversations: runtime.conversations,
    timeline: runtime.timeline,
    tmsGateway: runtime.tmsGateway,
    store: {
      hasAgentMessage: (id) => runtime.db.hasAgentMessage(id),
      setLanguage: (t, id, lang) => runtime.db.setLanguage(t, id, lang),
      setPendingState: (t, id, state, draft) => runtime.db.setPendingState(t, id, state, draft),
      addLlmCost: (t, id, cost) => runtime.db.addLlmCost(t, id, cost),
      getShipment: (t, awb) => runtime.db.getShipment(t, awb),
      getNdrEvent: (t, ndrId) => runtime.db.getNdrEvent(t, ndrId),
      getLatestNdrForAwb: (t, awb) => runtime.db.getLatestNdrForAwb(t, awb),
      ingestNdrEvent: (t, evt) => runtime.ndrStore.ingestNdrEvent(t, evt),
      listNdrsByAwb: async (tenant, awb) => {
        const page = await runtime.tmsClient.listNdrsByAwb(tenant, awb);
        return page.data;
      },
    },
  });
}
