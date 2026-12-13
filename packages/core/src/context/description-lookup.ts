import { loadMediaDescription } from '@cahciua/db';
import type { DB } from '@cahciua/db';

import type { DescriptionLookup } from './format';
import type { ResolvedChatConfig } from '../config/config';

export const createDescriptionLookup = (
  db: DB,
  chatConfig: Pick<ResolvedChatConfig, 'imageToText' | 'animationToText' | 'customEmojiToText'>,
): DescriptionLookup => (key, kind) => {
  if (kind === 'image' && !chatConfig.imageToText.enabled) return null;
  if (kind === 'animation' && !chatConfig.animationToText.enabled) return null;
  if (kind === 'custom_emoji' && !chatConfig.customEmojiToText.enabled) return null;
  return loadMediaDescription(db, key);
};
