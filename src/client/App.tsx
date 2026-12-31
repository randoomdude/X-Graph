import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Database, FileUp, Loader2, Sparkles, X } from 'lucide-react';
import { api } from './api/client';
import { CLASSIC_PRESET, DEMO_DEFAULT_NODE_COUNT } from '../shared/constants';
import type { AccountStatusPatch, DatasetSummary, GraphBuildRequest, HarvestJobStatus } from '../shared/types';
import { GraphRenderer } from './graph/canvasRenderer';
import { LayoutController } from './graph/layoutController';
import type { RenderGraph } from './graph/layoutController';
import { exportGraphAsPng } from './graph/pngExporter';
import { AccountSidebar } from './components/AccountSidebar';
import { ControlPanel, DEFAULT_SETTINGS } from './components/ControlPanel';
import type { ControlSettings } from './components/ControlPanel';
import { DEFAULT_EMBEDDING, DataSourcesModal } from './components/DataSourcesModal';
import type { DatasetChange, EmbeddingSettings, ModalTab } from './components/DataSourcesModal';

const SIDEBAR_WIDTH = 380;
const POLL_MS = 1500;
const MAX_POLL_FAILURES = 4;

interface Notice {
  kind: 'error' | 'info';
  text: string;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function App() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rendererRef = useRef<GraphRenderer | null>(null);
  const controllerRef = useRef<LayoutController | null>(null);

  const [summary, setSummary] = useState<DatasetSummary | null>(null);
  const [booting, setBooting] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  const [settings, setSettings] = useState<ControlSettings>(DEFAULT_SETTINGS);
  const [rootId, setRootId] = useState<string | null>(null);
  const [embedding, setEmbedding] = useState<EmbeddingSettings>(DEFAULT_EMBEDDING);

  const [graph, setGraph] = useState<RenderGraph | null>(null);
  const [graphVersion, setGraphVersion] = useState(0);
  const [building, setBuilding] = useState(false);
  const [selected, setSelected] = useState<number | null>(null);
  const [focusCommunity, setFocusCommunity] = useState<number | null>(null);

  const [warnings, setWarnings] = useState<string[]>([]);
  const [dismissedWarnings, setDismissedWarnings] = useState<string>('');

  const [modal, setModal] = useState<{ open: boolean; tab: ModalTab }>({ open: false, tab: 'archive' });
  const [job, setJob] = useState<HarvestJobStatus | null>(null);
  const [exportProgress, setExportProgress] = useState<{ fraction: number; label: string } | null>(null);

  // Latest values for callbacks that must not retrigger graph builds.
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const lastResolution = useRef<number>(settings.louvainResolution);

  // ───────── renderer + layout lifecycle (StrictMode-safe) ─────────
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const renderer = new GraphRenderer(canvas, {
      onSelect: (index) => setSelected(index),
    });
    const controller = new LayoutController({
      onPositions: () => renderer.notifyPositions(),
      onError: (message) => setNotice({ kind: 'error', text: `Layout worker error: ${message}` }),
    });
    rendererRef.current = renderer;
    controllerRef.current = controller;
    return () => {
      controller.dispose();
      renderer.destroy();
      rendererRef.current = null;
      controllerRef.current = null;
    };
  }, []);

  // ───────── dataset summary ─────────
  const applySummary = useCallback((next: DatasetSummary, preferredRoot?: string | null) => {
    setSummary(next);
    setRootId((current) => {
      if (preferredRoot && next.roots.some((r) => r.id === preferredRoot)) return preferredRoot;
      if (current && next.roots.some((r) => r.id === current)) return current;
      return next.roots[0]?.id ?? null;
    });
  }, []);

  useEffect(() => {
    const ac = new AbortController();
    api
      .datasetSummary(ac.signal)
      .then((s) => applySummary(s))
      .catch((e) => {
        if (!ac.signal.aborted) setNotice({ kind: 'error', text: errText(e) });
      })
      .finally(() => {
        if (!ac.signal.aborted) setBooting(false);
      });
    return () => ac.abort();
  }, [applySummary]);

  const refreshSummary = useCallback(
    async (preferredRoot?: string | null) => {
      try {
        applySummary(await api.datasetSummary(), preferredRoot);
      } catch (e) {
        setNotice({ kind: 'error', text: errText(e) });
      }
    },
    [applySummary],
  );

  // ───────── graph build (debounced; cancels stale requests) ─────────
  const embeddingConfig = useMemo(
    () => (embedding.enabled ? { baseUrl: embedding.baseUrl, model: embedding.model } : undefined),
    [embedding.enabled, embedding.baseUrl, embedding.model],
  );
  const { mode, edgeWeighting, topN, maxFriendRank, maxFriendRatio, mutualsOnly } = settings;
  const datasetVersion = summary?.datasetVersion ?? -1;
  const accountCount = summary?.accountCount ?? 0;

  useEffect(() => {
    const controller = controllerRef.current;
    const renderer = rendererRef.current;
    if (!controller || !renderer) return;
    if (accountCount === 0 || !rootId) {
      controller.dispose();
      renderer.setGraph(null);
      setGraph(null);
      setSelected(null);
      setFocusCommunity(null);
      setWarnings(accountCount > 0 && !rootId ? ['This dataset has no root account yet. Open Data Sources and set a root handle or ID.'] : []);
      setBuilding(false);
      return;
    }
    const request: GraphBuildRequest = {
      rootAccountId: rootId,
      mode,
      edgeWeighting,
      topN,
      maxFriendRank,
      maxFriendRatio,
      mutualsOnly,
      ...(embeddingConfig ? { embeddingConfig } : {}),
    };
    const ac = new AbortController();
    setBuilding(true);
    const timer = setTimeout(() => {
      api
        .buildGraph(request, ac.signal)
        .then((payload) => {
          if (ac.signal.aborted) return;
          const s = settingsRef.current;
          const built = controller.load(payload, s.louvainResolution, s.speed);
          lastResolution.current = s.louvainResolution;
          renderer.setGraph(built);
          setGraph(built);
          setGraphVersion((v) => v + 1);
          setSelected(null);
          setFocusCommunity(null);
          setWarnings(payload.warnings);
          setNotice(null);
        })
        .catch((e) => {
          if (ac.signal.aborted) return;
          setNotice({ kind: 'error', text: `Graph build failed: ${errText(e)}` });
        })
        .finally(() => {
          if (!ac.signal.aborted) setBuilding(false);
        });
    }, 350);
    return () => {
      clearTimeout(timer);
      ac.abort();
    };
  }, [datasetVersion, accountCount, rootId, mode, edgeWeighting, topN, maxFriendRank, maxFriendRatio, mutualsOnly, embeddingConfig]);

  // ───────── live setting effects (no backend rebuild) ─────────
  useEffect(() => {
    if (settings.louvainResolution === lastResolution.current) return;
    const t = setTimeout(() => {
      const controller = controllerRef.current;
      if (!controller?.current) return;
      lastResolution.current = settings.louvainResolution;
      controller.recolor(settings.louvainResolution);
      setFocusCommunity(null);
      setGraphVersion((v) => v + 1);
      rendererRef.current?.notifyStyle();
    }, 160);
    return () => clearTimeout(t);
  }, [settings.louvainResolution]);

  useEffect(() => {
    controllerRef.current?.setSpeed(settings.speed);
  }, [settings.speed]);

  useEffect(() => {
    rendererRef.current?.setOptions({
      showAvatars: settings.showAvatars,
      showRings: settings.showRings,
      focusCommunity,
    });
  }, [settings.showAvatars, settings.showRings, focusCommunity]);

  useEffect(() => {
    rendererRef.current?.setInsets({ right: selected !== null ? SIDEBAR_WIDTH : 0 });
  }, [selected]);

  // ───────── harvest polling ─────────
  const failures = useRef(0);
  useEffect(() => {
    if (!job || job.status !== 'running') return;
    let cancelled = false;
    const t = setTimeout(async () => {
      try {
        const next = await api.harvestJob(job.jobId);
        failures.current = 0;
        if (cancelled) return;
        setJob(next);
        if (next.status !== 'running') void refreshSummary();
      } catch (e) {
        if (cancelled) return;
        failures.current++;
        if (failures.current >= MAX_POLL_FAILURES) {
          setJob({ ...job, status: 'failed', error: `Lost contact with the server: ${errText(e)}` });
        } else {
          setJob({ ...job }); // retry on next tick
        }
      }
    }, POLL_MS);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [job, refreshSummary]);

  const onJobUpdate = useCallback(
    (next: HarvestJobStatus) => {
      failures.current = 0;
      setJob(next);
      if (next.status !== 'running') void refreshSummary();
    },
    [refreshSummary],
  );

  // ───────── actions ─────────
  const loadDemo = async (count: number) => {
    setBusy('demo');
    setNotice(null);
    try {
      applySummary(await api.seedDemo({ nodeCount: count }));
    } catch (e) {
      setNotice({ kind: 'error', text: errText(e) });
    } finally {
      setBusy(null);
    }
  };

  const onDatasetChanged = useCallback(
    (change: DatasetChange) => {
      if (change.cleared) {
        setJob(null);
        setWarnings([]);
      }
      if (change.importResult?.warnings.length) {
        setWarnings(change.importResult.warnings);
      }
      if (change.summary) applySummary(change.summary);
      else void refreshSummary(change.importResult?.rootAccountId);
    },
    [applySummary, refreshSummary],
  );

  const openModal = (tab: ModalTab) => setModal({ open: true, tab });
  const closeModal = useCallback(() => setModal((m) => ({ ...m, open: false })), []);
  const changeModalTab = useCallback((tab: ModalTab) => setModal((m) => ({ ...m, tab })), []);

  const patchSettings = useCallback((patch: Partial<ControlSettings>) => setSettings((s) => ({ ...s, ...patch })), []);

  const flyToNode = useCallback((index: number) => {
    const renderer = rendererRef.current;
    if (!renderer) return;
    renderer.select(index);
    setSelected(index);
    renderer.setInsets({ right: SIDEBAR_WIDTH });
    renderer.flyTo(index);
  }, []);

  const updateAccountStatus = useCallback(async (accountId: string, patch: AccountStatusPatch) => {
    try {
      const updated = await api.updateAccountStatus(accountId, patch);
      setGraph((current) => {
        if (!current) return current;
        const idx = current.indexById.get(accountId);
        if (idx === undefined) return current;
        const node = current.nodes[idx];
        node.isProtected = updated.isProtected;
        node.isDeleted = updated.isDeleted;
        node.isSuspended = Boolean(updated.isSuspended);
        return { ...current, nodes: [...current.nodes] };
      });
      rendererRef.current?.requestRender();
    } catch (e) {
      setNotice({ kind: 'error', text: errText(e) });
    }
  }, []);

  const closeSidebar = useCallback(() => {
    rendererRef.current?.select(null);
    setSelected(null);
  }, []);

  const resetAll = () => {
    setSettings((s) => ({
      ...s,
      topN: CLASSIC_PRESET.topN,
      maxFriendRank: CLASSIC_PRESET.maxFriendRank,
      maxFriendRatio: CLASSIC_PRESET.maxFriendRatio,
      mutualsOnly: CLASSIC_PRESET.mutualsOnly,
      louvainResolution: CLASSIC_PRESET.louvainResolution,
    }));
    setFocusCommunity(null);
    closeSidebar();
    controllerRef.current?.resetLayout();
    rendererRef.current?.fitView(true);
  };

  const doExport = async () => {
    if (!graph || exportProgress) return;
    setExportProgress({ fraction: 0, label: 'Preparing' });
    try {
      const root = graph.nodes.find((n) => n.isRoot)?.screenName ?? 'graph';
      const result = await exportGraphAsPng({
        nodes: graph.nodes,
        size: settings.exportSize,
        showAvatars: settings.showAvatars,
        showRings: settings.showRings,
        watermark: true,
        focusCommunity,
        filename: `x-graph-${root}-${settings.exportSize}.png`,
        onProgress: (fraction, label) => setExportProgress({ fraction, label }),
      });
      if (result.downscaled) {
        setNotice({
          kind: 'info',
          text: `Your browser could not allocate a ${settings.exportSize}px canvas, so the poster was exported at ${result.width}×${result.height}.`,
        });
      }
    } catch (e) {
      setNotice({ kind: 'error', text: `PNG export failed: ${errText(e)}` });
    } finally {
      setExportProgress(null);
    }
  };

  // ───────── derived ─────────
  const warningKey = warnings.join('\n');
  const showWarnings = warnings.length > 0 && warningKey !== dismissedWarnings;
  const showEmpty = !booting && summary !== null && summary.accountCount === 0;
  const roots = summary?.roots.map((r) => ({ id: r.id, screenName: r.screenName })) ?? [];
  const sidebarOpen = selected !== null && graph !== null && graph.nodes[selected] !== undefined;

  return (
    <div className="app">
      <div className="canvas-host">
        <canvas ref={canvasRef} className="graph-canvas" />
      </div>

      {booting && (
        <div className="center-overlay">
          <Loader2 className="spin" size={22} />
        </div>
      )}

      {showEmpty && (
        <div className="center-overlay">
          <div className="glass empty-card">
            <h1>X-Graph</h1>
            <p>Map the communities hiding in who you follow — and who they follow.</p>
            <button className="btn primary large" disabled={busy !== null} onClick={() => loadDemo(DEMO_DEFAULT_NODE_COUNT)}>
              {busy === 'demo' ? <Loader2 size={16} className="spin" /> : <Sparkles size={16} />}
              Load Demo X Network ({DEMO_DEFAULT_NODE_COUNT} accounts)
            </button>
            <div className="btn-row center">
              <button className="btn" onClick={() => openModal('archive')}>
                <FileUp size={14} /> Import X Archive
              </button>
              <button className="btn" onClick={() => openModal('har')}>
                <Database size={14} /> Local Browser (HAR) / Proxy
              </button>
            </div>
          </div>
        </div>
      )}

      {!showEmpty && !booting && (
        <ControlPanel
          settings={settings}
          onChange={patchSettings}
          graph={graph}
          graphVersion={graphVersion}
          building={building}
          roots={roots}
          rootId={rootId}
          onRootChange={setRootId}
          focusCommunity={focusCommunity}
          onFocusCommunity={setFocusCommunity}
          onFlyTo={flyToNode}
          onReset={resetAll}
          onExport={doExport}
          exportProgress={exportProgress}
          onOpenDataSources={() => openModal('archive')}
        />
      )}

      {sidebarOpen && graph && selected !== null && (
        <AccountSidebar
          graph={graph}
          index={selected}
          onClose={closeSidebar}
          onSelectNeighbor={flyToNode}
          onUpdateStatus={updateAccountStatus}
        />
      )}

      <div className="banners" style={{ right: sidebarOpen ? SIDEBAR_WIDTH + 24 : 16 }}>
        {showWarnings && (
          <div className="glass banner warn" role="status">
            <AlertTriangle size={15} />
            <div className="banner-text">
              {warnings.slice(0, 3).map((w, i) => (
                <div key={i}>{w}</div>
              ))}
              {warnings.length > 3 && <div className="muted">+{warnings.length - 3} more</div>}
            </div>
            <button className="icon-btn" aria-label="Dismiss warnings" onClick={() => setDismissedWarnings(warningKey)}>
              <X size={14} />
            </button>
          </div>
        )}
        {notice && (
          <div className={`glass banner ${notice.kind === 'error' ? 'error' : 'info'}`} role={notice.kind === 'error' ? 'alert' : 'status'}>
            <AlertTriangle size={15} />
            <div className="banner-text">{notice.text}</div>
            <button className="icon-btn" aria-label="Dismiss" onClick={() => setNotice(null)}>
              <X size={14} />
            </button>
          </div>
        )}
      </div>

      <DataSourcesModal
        open={modal.open}
        tab={modal.tab}
        onTabChange={changeModalTab}
        onClose={closeModal}
        summary={summary}
        rootAccountId={rootId}
        embedding={embedding}
        onEmbeddingChange={setEmbedding}
        job={job}
        onJobUpdate={onJobUpdate}
        onDatasetChanged={onDatasetChanged}
      />
    </div>
  );
}
