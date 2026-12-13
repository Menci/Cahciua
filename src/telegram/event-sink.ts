import type { CanonicalIMEvent } from '../adaptation/types';
import type { RenderedContext } from '../rendering/types';

export interface TelegramEventSink {
  persist(event: CanonicalIMEvent): void;
  publish(event: CanonicalIMEvent, options?: {
    hydrateAltText?: boolean;
    notifyDriver?: boolean;
  }): RenderedContext | undefined;
  accept(event: CanonicalIMEvent, options?: {
    hydrateAltText?: boolean;
    notifyDriver?: boolean;
  }): RenderedContext | undefined;
}

export const createTelegramEventSink = (deps: {
  configuredChatIds: ReadonlySet<string>;
  persistEvent: (event: CanonicalIMEvent) => number;
  hydrateAltText: (event: CanonicalIMEvent) => void;
  pushPipelineEvent: (chatId: string, event: CanonicalIMEvent, eventId?: number) => RenderedContext;
  handleDriverEvent: (chatId: string, context: RenderedContext) => void;
}): TelegramEventSink => {
  const persistedIds = new WeakMap<CanonicalIMEvent, number>();
  const published = new WeakMap<CanonicalIMEvent, RenderedContext>();
  const notified = new WeakSet<CanonicalIMEvent>();

  const persist = (event: CanonicalIMEvent): void => {
    if (persistedIds.has(event)) return;
    const id = deps.persistEvent(event);
    persistedIds.set(event, id);
  };

  const publish: TelegramEventSink['publish'] = (event, options = {}) => {
    if (!deps.configuredChatIds.has(event.chatId)) return undefined;
    let context = published.get(event);
    if (!context) {
      if (options.hydrateAltText !== false) deps.hydrateAltText(event);
      context = deps.pushPipelineEvent(event.chatId, event, persistedIds.get(event));
      published.set(event, context);
    }
    if (options.notifyDriver !== false && !notified.has(event)) {
      deps.handleDriverEvent(event.chatId, context);
      notified.add(event);
    }
    return context;
  };

  const accept: TelegramEventSink['accept'] = (event, options) => {
    persist(event);
    return publish(event, options);
  };

  return { persist, publish, accept };
};
