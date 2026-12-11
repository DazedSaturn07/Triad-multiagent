import type { EventRecord } from '@triad/contracts';

/** Formats an audit or stream event payload into concise human-readable text. */
export function formatEventPayload(event: Pick<EventRecord, 'type' | 'payload'>): string {
  const p = event.payload;
  if (typeof p.text === 'string' && p.text.trim()) return p.text.trim();
  if (typeof p.message === 'string' && p.message.trim()) return p.message.trim();
  if (typeof p.reason === 'string' && p.reason.trim()) return p.reason.trim();
  if (typeof p.from === 'string' && typeof p.to === 'string') {
    const task = typeof p.taskId === 'string' ? `${p.taskId}: ` : '';
    const extra = typeof p.errorClass === 'string' ? ` (${p.errorClass})` : '';
    return `${task}${p.from} → ${p.to}${extra}`;
  }
  if (typeof p.stage === 'string') {
    return typeof p.model === 'string' ? `${p.stage} (${p.model})` : p.stage;
  }
  return JSON.stringify(p);
}
