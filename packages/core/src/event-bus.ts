import type { EventRecord } from '@triad/contracts';

export type EventListener = (event: EventRecord) => void;

export class MissionEventBus {
  private readonly missionListeners = new Map<string, Set<EventListener>>();
  private readonly globalListeners = new Set<EventListener>();

  publish(event: EventRecord): void {
    const specific = this.missionListeners.get(event.missionId);
    if (specific) {
      for (const listener of specific) {
        try {
          listener(event);
        } catch {
          // Listener errors must never crash orchestrator state progression
        }
      }
    }
    for (const listener of this.globalListeners) {
      try {
        listener(event);
      } catch {
        // Ignore
      }
    }
  }

  subscribe(missionId: string, listener: EventListener): () => void {
    let set = this.missionListeners.get(missionId);
    if (!set) {
      set = new Set();
      this.missionListeners.set(missionId, set);
    }
    set.add(listener);
    return () => {
      const current = this.missionListeners.get(missionId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.missionListeners.delete(missionId);
      }
    };
  }

  subscribeAll(listener: EventListener): () => void {
    this.globalListeners.add(listener);
    return () => {
      this.globalListeners.delete(listener);
    };
  }
}
