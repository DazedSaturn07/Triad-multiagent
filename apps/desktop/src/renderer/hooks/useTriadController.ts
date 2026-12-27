import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CapabilityReport,
  EventRecord,
  MergePreview,
  Mission,
  MissionDetail,
  MissionProviders,
  Project,
  ProviderTestResult,
  TriadConfig,
} from '@triad/contracts';
import { hasElectronBridge, ipcInvoke, onTriadEvent } from '../lib/ipc.js';

const MAX_RENDERER_EVENTS = 500;

interface BannerMessage {
  kind: 'error' | 'info';
  text: string;
}

export function useTriadController() {
  const [banner, setBanner] = useState<BannerMessage | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [activeProject, setActiveProject] = useState<Project | null>(null);
  const [capabilities, setCapabilities] = useState<CapabilityReport[]>([]);
  const [probing, setProbing] = useState(false);

  const [missions, setMissions] = useState<Mission[]>([]);
  const [detail, setDetail] = useState<MissionDetail | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [events, setEvents] = useState<EventRecord[]>([]);
  const [config, setConfig] = useState<TriadConfig | null>(null);
  const [testResults, setTestResults] = useState<Record<string, ProviderTestResult>>({});
  const [testingProviders, setTestingProviders] = useState<string[]>([]);
  const [secretStatus, setSecretStatus] = useState<{
    available: boolean;
    storedProviderIds: string[];
  }>({
    available: false,
    storedProviderIds: [],
  });

  const activeMissionId = useRef<string | null>(null);
  const activeProjectId = useRef<string | null>(null);
  const projectLoad = useRef(0);
  const missionLoad = useRef(0);
  const missionListLoad = useRef(0);
  const activeSubId = useRef<string | null>(null);
  const bannerTimer = useRef<number | null>(null);
  const startKeys = useRef(new Map<string, string>());

  const clearBanner = useCallback(() => {
    if (bannerTimer.current !== null) {
      window.clearTimeout(bannerTimer.current);
      bannerTimer.current = null;
    }
    setBanner(null);
  }, []);

  const reportError = useCallback((text: string) => {
    if (bannerTimer.current !== null) {
      window.clearTimeout(bannerTimer.current);
      bannerTimer.current = null;
    }
    setBanner({ kind: 'error', text });
  }, []);

  const reportInfo = useCallback((text: string) => {
    if (bannerTimer.current !== null) {
      window.clearTimeout(bannerTimer.current);
    }
    setBanner({ kind: 'info', text });
    bannerTimer.current = window.setTimeout(() => {
      bannerTimer.current = null;
      setBanner((curr) => (curr?.kind === 'info' && curr.text === text ? null : curr));
    }, 6000);
  }, []);

  useEffect(
    () => () => {
      if (bannerTimer.current !== null) window.clearTimeout(bannerTimer.current);
    },
    [],
  );

  const applyMissionDetail = useCallback((next: MissionDetail) => {
    setDetail((current) => {
      const sequence = next.recentEvents.at(-1)?.sequence ?? 0;
      const currentSequence = current?.recentEvents.at(-1)?.sequence ?? 0;
      return current?.mission.id === next.mission.id && currentSequence > sequence ? current : next;
    });
    setMissions((current) =>
      current.map((mission) =>
        mission.id === next.mission.id && mission.updatedAt <= next.mission.updatedAt
          ? next.mission
          : mission,
      ),
    );
  }, []);

  const refreshMissions = useCallback(async (projectId: string) => {
    const req = ++missionListLoad.current;
    const res = await ipcInvoke('mission.list', { projectId });
    if (req !== missionListLoad.current || activeProjectId.current !== projectId) return;
    if (res.ok) setMissions(res.data);
  }, []);

  const resetMission = useCallback(() => {
    missionLoad.current += 1;
    activeMissionId.current = null;
    const subscriptionId = activeSubId.current;
    activeSubId.current = null;
    if (subscriptionId) void ipcInvoke('events.unsubscribe', { subscriptionId });
    setDetail(null);
    setSelectedTaskId(null);
    setEvents([]);
  }, []);

  const loadMissionDetail = useCallback(
    async (missionId: string) => {
      const load = ++missionLoad.current;
      const res = await ipcInvoke('mission.get', { missionId });
      if (load !== missionLoad.current) return;
      if (!res.ok) {
        reportError(res.error.message);
        return;
      }
      applyMissionDetail(res.data);

      if (activeMissionId.current !== missionId) {
        const subscriptionId = activeSubId.current;
        if (subscriptionId) void ipcInvoke('events.unsubscribe', { subscriptionId });
        activeMissionId.current = missionId;
        activeSubId.current = null;
        setSelectedTaskId(null);
        setEvents(res.data.recentEvents.slice(-MAX_RENDERER_EVENTS));
      }
      if (activeSubId.current) return;

      const lastSeq = res.data.recentEvents.at(-1)?.sequence ?? 0;
      const sub = await ipcInvoke('events.subscribe', { missionId, sinceSequence: lastSeq });
      if (!sub.ok) {
        if (load === missionLoad.current) reportError(sub.error.message);
        return;
      }
      if (load !== missionLoad.current) {
        void ipcInvoke('events.unsubscribe', { subscriptionId: sub.data.subscriptionId });
        return;
      }
      activeSubId.current = sub.data.subscriptionId;
      setEvents((prev) => mergeEvents(prev, sub.data.replayed));
    },
    [applyMissionDetail, reportError],
  );

  useEffect(() => {
    if (!hasElectronBridge()) return;
    let cancelled = false;
    void (async () => {
      const [projRes, cfgRes] = await Promise.all([
        ipcInvoke('project.list', {}),
        ipcInvoke('config.get', {}),
      ]);
      if (cancelled) return;
      if (projRes.ok) {
        setProjects(projRes.data);
        if (projRes.data[0] && activeProjectId.current === null) {
          activeProjectId.current = projRes.data[0].id;
          setActiveProject(projRes.data[0]);
          void refreshMissions(projRes.data[0].id);
        }
      }
      if (cfgRes.ok) setConfig(cfgRes.data);
      const secretsRes = await ipcInvoke('secrets.status', {});
      if (cancelled) return;
      if (secretsRes.ok) setSecretStatus(secretsRes.data);

      setProbing(true);
      const probeRes = await ipcInvoke('providers.probe', {});
      if (cancelled) return;
      if (probeRes.ok) setCapabilities(probeRes.data);
      setProbing(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [refreshMissions]);

  useEffect(() => {
    const unsubscribe = onTriadEvent((evt) => {
      if (evt.missionId !== activeMissionId.current) return;
      setEvents((prev) => mergeEvents(prev, [evt]));
      if (
        evt.type.endsWith('.status_changed') ||
        evt.type === 'task.leased' ||
        evt.type === 'approval.created' ||
        evt.type === 'approval.resolved' ||
        evt.type === 'decision.recorded'
      ) {
        void ipcInvoke('mission.get', { missionId: evt.missionId }).then((res) => {
          if (res.ok && evt.missionId === activeMissionId.current) applyMissionDetail(res.data);
        });
      }
    });
    return () => {
      missionLoad.current += 1;
      activeMissionId.current = null;
      unsubscribe();
      const subscriptionId = activeSubId.current;
      activeSubId.current = null;
      if (subscriptionId) void ipcInvoke('events.unsubscribe', { subscriptionId });
    };
  }, [applyMissionDetail]);

  const openProject = async (path: string, initialize = false): Promise<boolean> => {
    const request = ++projectLoad.current;
    const res = await ipcInvoke(initialize ? 'project.initialize' : 'project.open', { path });
    if (request !== projectLoad.current) return false;
    if (!res.ok) {
      reportError(res.error.message);
      return false;
    }
    if (res.data.id !== activeProjectId.current) {
      resetMission();
      setMissions([]);
    }
    activeProjectId.current = res.data.id;
    setActiveProject(res.data);
    const listRes = await ipcInvoke('project.list', {});
    if (request !== projectLoad.current) return false;
    if (listRes.ok) setProjects(listRes.data);
    if (activeProjectId.current === res.data.id) {
      await refreshMissions(res.data.id);
    }
    if (request !== projectLoad.current) return false;
    reportInfo(`Opened project "${res.data.name}".`);
    return true;
  };

  const selectProject = (proj: Project) => {
    projectLoad.current += 1;
    if (proj.id !== activeProjectId.current) {
      resetMission();
      setMissions([]);
    }
    activeProjectId.current = proj.id;
    setActiveProject(proj);
    void refreshMissions(proj.id);
  };

  const probeProviders = async () => {
    setProbing(true);
    const res = await ipcInvoke('providers.probe', {});
    setProbing(false);
    if (!res.ok) return reportError(res.error.message);
    setCapabilities(res.data);
    setTestResults({});
  };

  const testProvider = async (providerId: string) => {
    setTestingProviders((current) => [...current, providerId]);
    const res = await ipcInvoke('providers.test', { providerId });
    setTestingProviders((current) => current.filter((id) => id !== providerId));
    if (!res.ok) return reportError(res.error.message);
    setTestResults((current) => ({ ...current, [providerId]: res.data }));
    // A test updates the cached status without changing binary discovery.
    const probeRes = await ipcInvoke('providers.status', {});
    if (probeRes.ok) setCapabilities(probeRes.data);
  };

  const refreshSecretStatus = async () => {
    const res = await ipcInvoke('secrets.status', {});
    if (res.ok) setSecretStatus(res.data);
  };

  const setApiKey = async (providerId: string, apiKey: string): Promise<boolean> => {
    const res = await ipcInvoke('secrets.set', { providerId, apiKey });
    if (!res.ok) {
      reportError(res.error.message);
      return false;
    }
    await refreshSecretStatus();
    reportInfo('API key stored with OS encryption.');
    await probeProviders();
    return true;
  };

  const clearApiKey = async (providerId: string) => {
    const res = await ipcInvoke('secrets.clear', { providerId });
    if (!res.ok) return reportError(res.error.message);
    await refreshSecretStatus();
    reportInfo('API key removed.');
    await probeProviders();
  };

  const createAndPlanMission = async (
    prompt: string,
    providers?: MissionProviders,
  ): Promise<boolean> => {
    const projectId = activeProjectId.current;
    if (!projectId) return false;
    const created = await ipcInvoke('mission.create', {
      projectId,
      prompt,
      providers,
    });
    if (!created.ok) {
      reportError(created.error.message);
      return false;
    }
    const planned = await ipcInvoke('mission.plan', { missionId: created.data.id });
    if (!planned.ok) {
      reportError(planned.error.message);
      return false;
    }
    if (activeProjectId.current !== projectId) return true;
    await refreshMissions(projectId);
    if (activeProjectId.current === projectId) {
      await loadMissionDetail(created.data.id);
    }
    return true;
  };

  const regeneratePlan = async () => {
    const missionId = activeMissionId.current;
    if (!missionId) return;
    const res = await ipcInvoke('mission.plan', { missionId });
    if (!res.ok) return reportError(res.error.message);
    if (activeMissionId.current === missionId) await loadMissionDetail(missionId);
  };

  const approvePlan = async (revision: number, assignments?: Record<string, string>) => {
    const missionId = activeMissionId.current;
    if (!missionId) return;
    const res = await ipcInvoke('mission.approvePlan', {
      missionId,
      revision,
      assignments,
    });
    if (!res.ok) return reportError(res.error.message);
    if (activeMissionId.current === missionId) await loadMissionDetail(missionId);
    reportInfo(`Approved Plan v${revision}. Ready to start execution.`);
  };

  const startMission = async (): Promise<boolean> => {
    const missionId = activeMissionId.current;
    if (!missionId) return false;
    const existingKey = startKeys.current.get(missionId);
    const idempotencyKey = existingKey ?? `start-${missionId}-${Date.now()}`;
    startKeys.current.set(missionId, idempotencyKey);
    const res = await ipcInvoke('mission.start', {
      missionId,
      idempotencyKey,
    });
    if (!res.ok) {
      reportError(res.error.message);
      return false;
    }
    startKeys.current.delete(missionId);
    if (activeMissionId.current === missionId) await loadMissionDetail(missionId);
    return true;
  };

  const pauseMission = async () => {
    const missionId = activeMissionId.current;
    if (!missionId) return;
    const res = await ipcInvoke('mission.pause', { missionId });
    if (!res.ok) return reportError(res.error.message);
    if (activeMissionId.current === missionId) await loadMissionDetail(missionId);
  };

  const cancelMission = async () => {
    const missionId = activeMissionId.current;
    if (!missionId) return;
    const res = await ipcInvoke('mission.cancel', { missionId });
    if (!res.ok) return reportError(res.error.message);
    if (activeMissionId.current === missionId) await loadMissionDetail(missionId);
  };

  const resolveApproval = async (approvalId: string, decision: 'approved' | 'rejected') => {
    const missionId = activeMissionId.current;
    const res = await ipcInvoke('approval.resolve', { approvalId, decision });
    if (!res.ok) return reportError(res.error.message);
    if (missionId && activeMissionId.current === missionId) await loadMissionDetail(missionId);
    reportInfo(`Approval ${decision}.`);
  };

  const retryTask = async (taskId: string) => {
    const missionId = activeMissionId.current;
    const res = await ipcInvoke('task.retry', { taskId });
    if (!res.ok) return reportError(res.error.message);
    if (missionId && activeMissionId.current === missionId) await loadMissionDetail(missionId);
  };

  const cancelTask = async (taskId: string) => {
    const missionId = activeMissionId.current;
    const res = await ipcInvoke('task.cancel', { taskId });
    if (!res.ok) return reportError(res.error.message);
    if (missionId && activeMissionId.current === missionId) await loadMissionDetail(missionId);
  };

  const recordDecision = async (input: {
    key: string;
    question: string;
    choice: string;
    rationale: string;
  }) => {
    const missionId = activeMissionId.current;
    if (!missionId) return;
    const res = await ipcInvoke('decision.record', {
      missionId,
      ...input,
      approver: 'user',
    });
    if (!res.ok) return reportError(res.error.message);
    if (activeMissionId.current === missionId) await loadMissionDetail(missionId);
    reportInfo(`Recorded ADR "${res.data.key}" v${res.data.revision}.`);
  };

  const previewMerge = async (taskId: string): Promise<MergePreview | null> => {
    const res = await ipcInvoke('integration.preview', { taskId });
    if (!res.ok) {
      reportError(res.error.message);
      return null;
    }
    return res.data;
  };

  const approveMerge = async (taskId: string, expectedBaseSha: string, expectedTaskSha: string) => {
    const missionId = activeMissionId.current;
    const res = await ipcInvoke('integration.approve', {
      taskId,
      expectedBaseSha,
      expectedTaskSha,
    });
    if (!res.ok) return reportError(res.error.message);
    if (missionId && activeMissionId.current === missionId) await loadMissionDetail(missionId);
    reportInfo(res.data.message);
  };

  const reloadAccounts = useCallback(async () => {
    const [saved, status] = await Promise.all([
      ipcInvoke('config.get', {}),
      ipcInvoke('providers.status', {}),
    ]);
    if (saved.ok) setConfig(saved.data);
    if (status.ok) setCapabilities(status.data);
  }, []);

  const saveConfig = async (next: TriadConfig): Promise<boolean> => {
    const res = await ipcInvoke('config.update', next);
    if (!res.ok) {
      reportError(res.error.message);
      return false;
    }
    setConfig(res.data);
    reportInfo('Settings saved.');
    await refreshSecretStatus();
    await probeProviders();
    return true;
  };

  const exportMission = async (format: 'json' | 'md') => {
    if (!detail) return;
    const res = await ipcInvoke('mission.export', { missionId: detail.mission.id, format });
    if (!res.ok) return reportError(res.error.message);
    reportInfo(`Exported scrubbed report to ${res.data.path}`);
  };

  const backupDatabase = async () => {
    const res = await ipcInvoke('system.backup', {});
    if (!res.ok) return reportError(res.error.message);
    reportInfo(`SQLite online backup written to ${res.data.path}`);
  };

  const pruneLogs = async (retentionDays: number) => {
    const res = await ipcInvoke('system.pruneLogs', { retentionDays });
    if (!res.ok) return reportError(res.error.message);
    reportInfo(`Pruned ${res.data.prunedCount} expired ephemeral stream log(s).`);
  };

  const deleteProjectData = async (projectId: string) => {
    const res = await ipcInvoke('project.deleteData', { projectId });
    if (!res.ok) return reportError(res.error.message);
    if (activeProjectId.current === projectId) {
      activeProjectId.current = null;
      setActiveProject(null);
      resetMission();
      setMissions([]);
    }
    const list = await ipcInvoke('project.list', {});
    if (list.ok) setProjects(list.data);
    reportInfo('Deleted Triad project database records (source Git repository untouched).');
  };

  return {
    banner,
    clearBanner,
    projects,
    activeProject,
    capabilities,
    probing,
    testResults,
    testingProviders,
    testProvider,
    secretStatus,
    setApiKey,
    clearApiKey,
    missions,
    detail,
    selectedTaskId,
    setSelectedTaskId,
    events,
    config,
    loadMissionDetail,
    openProject,
    selectProject,
    probeProviders,
    createAndPlanMission,
    regeneratePlan,
    approvePlan,
    startMission,
    pauseMission,
    cancelMission,
    resolveApproval,
    retryTask,
    cancelTask,
    recordDecision,
    previewMerge,
    approveMerge,
    saveConfig,
    reloadAccounts,
    exportMission,
    backupDatabase,
    pruneLogs,
    deleteProjectData,
  };
}

function mergeEvents(current: EventRecord[], incoming: EventRecord[]): EventRecord[] {
  const events = new Map(current.map((event) => [event.id, event]));
  for (const event of incoming) events.set(event.id, event);
  return [...events.values()].sort((a, b) => a.sequence - b.sequence).slice(-MAX_RENDERER_EVENTS);
}
