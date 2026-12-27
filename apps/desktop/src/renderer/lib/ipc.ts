import type { ApiError, EventRecord, IpcChannel, IpcRequest, IpcResponse } from '@triad/contracts';

type IpcResult<T> = { ok: true; data: T } | { ok: false; error: ApiError };

interface TriadBridge {
  invoke<C extends IpcChannel>(
    channel: C,
    payload?: IpcRequest<C>,
  ): Promise<IpcResult<IpcResponse<C>>>;
  pickRepo(): Promise<{ ok: boolean; data: string | null }>;
  onEvent(listener: (event: EventRecord) => void): () => void;
}

declare global {
  interface Window {
    triad?: TriadBridge;
  }
}

export function hasElectronBridge(): boolean {
  return typeof window !== 'undefined' && typeof window.triad !== 'undefined';
}

export async function ipcInvoke<C extends IpcChannel>(
  channel: C,
  payload?: IpcRequest<C>,
): Promise<IpcResult<IpcResponse<C>>> {
  if (!window.triad) {
    return {
      ok: false,
      error: {
        code: 'NO_ELECTRON_BRIDGE',
        message: 'Triad desktop IPC bridge is unavailable. Launch Triad inside Electron.',
        retryable: false,
      },
    };
  }
  try {
    return await window.triad.invoke(channel, payload);
  } catch {
    // A disconnected transport can reject outside the main process error envelope.
    return {
      ok: false,
      error: {
        code: 'IPC_TRANSPORT_ERROR',
        message: 'Could not reach the desktop process. Check the connection and try again.',
        retryable: true,
      },
    };
  }
}

export async function pickRepoDialog(): Promise<string | null> {
  if (!window.triad) return null;
  try {
    const res = await window.triad.pickRepo();
    return res.ok ? res.data : null;
  } catch {
    return null;
  }
}

export function onTriadEvent(listener: (event: EventRecord) => void): () => void {
  if (!window.triad) return () => undefined;
  return window.triad.onEvent(listener);
}
