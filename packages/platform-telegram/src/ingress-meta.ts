import type { TelegramMessage, TelegramMessageDelete, TelegramMessageEdit } from './message/types';

export interface IngressMetadata {
  receivedAtMs: number;
  utcOffsetMin: number;
}

export type IngressTelegramMessage = TelegramMessage & IngressMetadata;
export type IngressTelegramMessageEdit = TelegramMessageEdit & IngressMetadata;
export type IngressTelegramMessageDelete = TelegramMessageDelete & IngressMetadata;

export const captureIngressMetadata = <T>(value: T, nowMs = Date.now()): T & IngressMetadata => ({
  ...value,
  receivedAtMs: nowMs,
  utcOffsetMin: -new Date(nowMs).getTimezoneOffset(),
});
