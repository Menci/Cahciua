import type { AgentSessionRecord, ContextSegment } from '@cahciua/contracts';
import type { AgentSessionStore } from '@cahciua/db';
import { getLlmProtocol } from '@cahciua/llm';
import type { ProviderFormat } from '@cahciua/llm';

import { transcriptToSegments } from '../context';

export const LLM_ADAPTER_KIND: Record<ProviderFormat, string> = {
  'anthropic-messages': 'llm:anthropic-messages',
  'responses': 'llm:openai-responses',
  'openai-chat': 'llm:openai-chat',
};

const FORMAT_BY_ADAPTER_KIND = new Map<string, ProviderFormat>(
  (Object.entries(LLM_ADAPTER_KIND) as Array<[ProviderFormat, string]>).map(([fmt, kind]) => [kind, fmt]),
);

/**
 * Returns `null` when no local transcript can be extracted (unseeded sessions,
 * remote-history adapters such as ACP, or sessions with no extractable entries).
 */
export const extractPersistedSessionSegments = (
  session: AgentSessionRecord,
  store: AgentSessionStore,
): ContextSegment[] | null => {
  if (session.needsSeed) return null;
  const format = FORMAT_BY_ADAPTER_KIND.get(session.adapterKind);
  if (!format) return null;
  const rows = store.loadEntries(session.id);
  const items = getLlmProtocol(format).extractTranscript(rows.map(r => r.entry));
  if (items.length === 0) return null;
  return transcriptToSegments(items, session.seedSummary ? { stripLeadingSummary: session.seedSummary } : undefined);
};
