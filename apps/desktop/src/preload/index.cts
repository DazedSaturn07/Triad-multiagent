import { contextBridge, ipcRenderer } from 'electron';

// Narrow preload bridge: zero raw ipcRenderer or Node exposure in renderer.
const ALLOWED_CHANNELS = new Set([
  'project.open',
  'project.list',
  'project.initialize',
  'providers.status',
  'project.deleteData',
  'accounts.start',
  'accounts.status',
  'accounts.list',
  'accounts.setEnabled',
  'accounts.remove',
  'accounts.openBrowser',
  'accounts.code',
  'accounts.cancel',
  'accounts.install',
  'accounts.installHelp',
  'providers.probe',
  'providers.test',
  'secrets.status',
  'secrets.set',
  'secrets.clear',
  'mission.create',
  'mission.list',
  'mission.plan',
  'mission.approvePlan',
  'mission.start',
  'mission.pause',
  'mission.cancel',
  'mission.get',
  'mission.metrics',
  'task.retry',
  'task.cancel',
  'approval.resolve',
  'decision.record',
  'context.list',
  'integration.preview',
  'integration.approve',
  'mission.export',
  'events.subscribe',
  'events.unsubscribe',
  'config.get',
  'config.update',
  'system.backup',
  'system.pruneLogs',
]);

contextBridge.exposeInMainWorld('triad', {
  invoke(channel: string, payload?: unknown): Promise<unknown> {
    if (!ALLOWED_CHANNELS.has(channel)) {
      return Promise.resolve({
        ok: false,
        error: {
          code: 'CHANNEL_NOT_ALLOWED',
          message: `Channel "${channel}" is not exposed by preload bridge.`,
          retryable: false,
        },
      });
    }
    return ipcRenderer.invoke(`triad:${channel}`, payload ?? {});
  },
  pickRepo(): Promise<{ ok: boolean; data: string | null }> {
    return ipcRenderer.invoke('triad:dialog.pickRepo') as Promise<{
      ok: boolean;
      data: string | null;
    }>;
  },
  onEvent(listener: (event: unknown) => void): () => void {
    const wrapped = (_evt: unknown, data: unknown) => listener(data);
    ipcRenderer.on('triad:event', wrapped);
    return () => {
      ipcRenderer.removeListener('triad:event', wrapped);
    };
  },
});
