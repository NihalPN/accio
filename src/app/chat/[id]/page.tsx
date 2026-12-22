import { ChatClient } from '../ChatClient';

export default async function ChatConversationPage(props: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ t?: string }>;
}) {
  const { id } = await props.params;
  const { t } = await props.searchParams;

  return <ChatClient conversationId={id} token={t ?? ''} />;
}
