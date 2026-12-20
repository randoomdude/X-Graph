import { useCallback, useEffect, useRef, useState } from 'react';
import type { DragEvent, ReactNode } from 'react';
import { AlertTriangle, CheckCircle2, FileUp, Loader2, Trash2, X } from 'lucide-react';
import { api } from '../api/client';
import {
  APIFY_DEFAULT_ACTOR_ID,
  DEFAULT_FORCE_REFRESH_DAYS,
  DEFAULT_MAX_ACCOUNT_FOLLOWS,
  DEFAULT_MAX_BUDGET_USD,
  DEFAULT_SAMPLE_LIMIT,
  DEMO_NODE_COUNT_OPTIONS,
} from '../../shared/constants';
import type {
  DatasetSummary,
  HarvestCostEstimate,
  HarvestJobStatus,
  HarvestProvider,
  ImportResult,
  RelationType,
} from '../../shared/types';

export type ModalTab = 'archive' | 'api' | 'har';

export interface EmbeddingSettings {
  enabled: boolean;
  baseUrl: string;
  model: string;
}

export const DEFAULT_EMBEDDING: EmbeddingSettings = {
  enabled: false,
  baseUrl: 'http://localhost:11434/v1/embeddings',
  model: 'nomic-embed-text',
};

export interface DatasetChange {
  summary?: DatasetSummary;
  importResult?: ImportResult;
  cleared?: boolean;
}

export interface DataSourcesModalProps {
  open: boolean;
  tab: ModalTab;
  onTabChange: (tab: ModalTab) => void;
  onClose: () => void;
  summary: DatasetSummary | null;
  rootAccountId: string | null;
  embedding: EmbeddingSettings;
  onEmbeddingChange: (next: EmbeddingSettings) => void;
  job: HarvestJobStatus | null;
  onJobUpdate: (job: HarvestJobStatus) => void;
  onDatasetChanged: (change: DatasetChange) => void;
}

const money = (n: number) => `$${n.toFixed(n < 0.1 ? 4 : 2)}`;
const msg = (err: unknown) => (err instanceof Error ? err.message : String(err));

function DropZone(props: {
  accept: string;
  multiple?: boolean;
  label: ReactNode;
  hint?: string;
  onFiles: (files: File[]) => void;
}) {
  const [over, setOver] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    const files = Array.from(e.dataTransfer.files);
    if (files.length) props.onFiles(props.multiple ? files : files.slice(0, 1));
  };
  return (
    <div
      className={`dropzone${over ? ' over' : ''}`}
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={onDrop}
      onClick={() => inputRef.current?.click()}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          inputRef.current?.click();
        }
      }}
    >
      <FileUp size={22} />
      <div>{props.label}</div>
      {props.hint && <small>{props.hint}</small>}
      <input
        ref={inputRef}
        type="file"
        hidden
        accept={props.accept}
        multiple={props.multiple}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          if (files.length) props.onFiles(files);
          e.target.value = '';
        }}
      />
    </div>
  );
}

function Notice({ kind, children }: { kind: 'ok' | 'error' | 'warn'; children: ReactNode }) {
  return (
    <div className={`notice ${kind}`} role={kind === 'error' ? 'alert' : 'status'}>
      {kind === 'ok' ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />}
      <div>{children}</div>
    </div>
  );
}

export function DataSourcesModal(props: DataSourcesModalProps) {
  const { open, tab, onClose } = props;

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="glass modal" role="dialog" aria-modal="true" aria-label="Data Sources">
        <header className="modal-head">
          <h2>Data Sources</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </header>
        <nav className="tabs" role="tablist">
          {(
            [
              ['archive', 'X Archive & Demo'],
              ['api', 'Sampled API (SocialData / Apify)'],
              ['har', 'Local Browser (HAR) & Proxy'],
            ] as Array<[ModalTab, string]>
          ).map(([id, label]) => (
            <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? 'on' : ''} onClick={() => props.onTabChange(id)}>
              {label}
            </button>
          ))}
        </nav>
        <div className="modal-body">
          {tab === 'archive' && <ArchiveTab {...props} />}
          {tab === 'api' && <ApiTab {...props} />}
          {tab === 'har' && <HarTab {...props} />}
        </div>
      </div>
    </div>
  );
}

// ─────────────────────────── Tab 1: X Archive & Demo ───────────────────────────

function ArchiveTab({ summary, onDatasetChanged, onClose }: DataSourcesModalProps) {
  const [files, setFiles] = useState<File[]>([]);
  const [root, setRoot] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);

  const addFiles = (incoming: File[]) => {
    const ok = incoming.filter((f) => /\.(js|json|csv)$/i.test(f.name));
    if (ok.length < incoming.length) setError('Only .js, .json and .csv files from an X data archive are supported.');
    else setError(null);
    setFiles((prev) => {
      const byName = new Map(prev.map((f) => [f.name, f]));
      ok.forEach((f) => byName.set(f.name, f));
      return [...byName.values()];
    });
  };

  const runImport = async () => {
    setBusy('import');
    setError(null);
    setResult(null);
    try {
      const payloadFiles = await Promise.all(files.map(async (f) => ({ name: f.name, content: await f.text() })));
      const trimmed = root.trim().replace(/^@/, '');
      const res = await api.importXArchive({
        files: payloadFiles,
        ...(trimmed ? (/^\d+$/.test(trimmed) ? { rootAccountId: trimmed } : { rootScreenName: trimmed }) : {}),
      });
      setResult(res);
      setFiles([]);
      onDatasetChanged({ importResult: res });
    } catch (err) {
      setError(msg(err));
    } finally {
      setBusy(null);
    }
  };

  const seed = async (count: number) => {
    setBusy(`demo-${count}`);
    setError(null);
    try {
      const next = await api.seedDemo({ nodeCount: count });
      onDatasetChanged({ summary: next });
      onClose();
    } catch (err) {
      setError(msg(err));
    } finally {
      setBusy(null);
    }
  };

  const clear = async () => {
    if (!confirmClear) {
      setConfirmClear(true);
      return;
    }
    setBusy('clear');
    setError(null);
    try {
      const next = await api.clearDataset();
      setConfirmClear(false);
      setResult(null);
      onDatasetChanged({ summary: next, cleared: true });
    } catch (err) {
      setError(msg(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="tab-pane">
      <section className="card">
        <h3>Import your X data archive</h3>
        <p className="muted">
          Request your archive in X → Settings → Your account → Download an archive. Drop <code>following.js</code>,{' '}
          <code>follower.js</code>, <code>like.js</code>, <code>tweets.js</code>, or <code>.json</code> / <code>.csv</code> exports. Files are parsed by the local server and never leave your machine.
        </p>
        <DropZone
          accept=".js,.json,.csv"
          multiple
          label={<strong>Drop archive files here, or click to browse</strong>}
          hint="following.js · follower.js · like.js · tweets.js · .json · .csv"
          onFiles={addFiles}
        />
        {files.length > 0 && (
          <ul className="file-list">
            {files.map((f) => (
              <li key={f.name}>
                <span>{f.name}</span>
                <small>{(f.size / 1024).toFixed(f.size > 1_048_576 ? 0 : 1)} KB</small>
                <button className="icon-btn" aria-label={`Remove ${f.name}`} onClick={() => setFiles((p) => p.filter((x) => x !== f))}>
                  <X size={13} />
                </button>
              </li>
            ))}
          </ul>
        )}
        <label className="field">
          <span className="field-head">
            <span>Root handle or ID (optional)</span>
          </span>
          <input type="text" placeholder="@yourhandle or 123456789" value={root} onChange={(e) => setRoot(e.target.value)} />
        </label>
        <button className="btn primary" disabled={files.length === 0 || busy !== null} onClick={runImport}>
          {busy === 'import' ? <Loader2 size={14} className="spin" /> : <FileUp size={14} />} Import {files.length > 0 ? `${files.length} file${files.length > 1 ? 's' : ''}` : 'archive'}
        </button>
        {result && (
          <Notice kind="ok">
            Imported {result.importedAccounts.toLocaleString()} accounts, {result.importedRelations.toLocaleString()} relations and{' '}
            {result.importedInteractions.toLocaleString()} interactions.
            {result.warnings.map((w, i) => (
              <div key={i} className="muted">
                {w}
              </div>
            ))}
          </Notice>
        )}
      </section>

      <section className="card">
        <h3>Demo network</h3>
        <p className="muted">Generate a synthetic X follow network to explore the UI instantly. No API keys, no data leaves your machine.</p>
        <div className="btn-row">
          {DEMO_NODE_COUNT_OPTIONS.map((n) => (
            <button key={n} className="btn" disabled={busy !== null} onClick={() => seed(n)}>
              {busy === `demo-${n}` ? <Loader2 size={14} className="spin" /> : null} {n.toLocaleString()} accounts
            </button>
          ))}
        </div>
      </section>

      <section className="card danger-zone">
        <h3>Dataset</h3>
        <p className="muted">
          {summary
            ? `${summary.accountCount.toLocaleString()} accounts · ${summary.totalRelationEdges.toLocaleString()} relations · ${summary.cachedAvatarCount.toLocaleString()} cached avatars`
            : 'Loading…'}
        </p>
        <div className="btn-row">
          <button className={`btn${confirmClear ? ' danger' : ''}`} disabled={busy !== null || !summary || summary.accountCount === 0} onClick={clear}>
            {busy === 'clear' ? <Loader2 size={14} className="spin" /> : <Trash2 size={14} />}
            {confirmClear ? 'Click again to permanently clear' : 'Clear dataset'}
          </button>
          {confirmClear && (
            <button className="btn" onClick={() => setConfirmClear(false)}>
              Keep data
            </button>
          )}
        </div>
      </section>

      {error && <Notice kind="error">{error}</Notice>}
    </div>
  );
}

// ─────────────────────────── Tab 2: Sampled API ───────────────────────────

function ApiTab({ rootAccountId, job, onJobUpdate, summary }: DataSourcesModalProps) {
  const [provider, setProvider] = useState<HarvestProvider>('socialdata');
  const [apiKey, setApiKey] = useState('');
  const [actorId, setActorId] = useState('');
  const [rootId, setRootId] = useState(rootAccountId ?? '');
  const [relation, setRelation] = useState<RelationType>('friends');
  const [sampleLimit, setSampleLimit] = useState(DEFAULT_SAMPLE_LIMIT);
  const [maxFollows, setMaxFollows] = useState(DEFAULT_MAX_ACCOUNT_FOLLOWS);
  const [refreshDays, setRefreshDays] = useState(DEFAULT_FORCE_REFRESH_DAYS);
  const [includeProfiles, setIncludeProfiles] = useState(true);
  const [cap, setCap] = useState(String(DEFAULT_MAX_BUDGET_USD));
  const [confirmSpend, setConfirmSpend] = useState(false);
  const [estimate, setEstimate] = useState<HarvestCostEstimate | null>(null);
  const [busy, setBusy] = useState<'estimate' | 'start' | 'cancel' | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!rootId && rootAccountId) setRootId(rootAccountId);
  }, [rootAccountId, rootId]);

  const capValue = Number(cap);
  const capValid = Number.isFinite(capValue) && capValue > 0;
  const running = job?.status === 'running';

  const baseRequest = () => ({
    provider,
    rootAccountId: rootId.trim(),
    relationType: relation,
    sampleLimit,
    maxAccountFollows: maxFollows,
    includeProfileLookup: includeProfiles,
    forceRefreshDays: refreshDays,
    ...(provider === 'apify' && actorId.trim() ? { apifyActorId: actorId.trim() } : {}),
  });

  const runEstimate = async () => {
    setBusy('estimate');
    setError(null);
    try {
      setEstimate(await api.estimateHarvest(baseRequest()));
    } catch (err) {
      setError(msg(err));
      setEstimate(null);
    } finally {
      setBusy(null);
    }
  };

  const start = async () => {
    setBusy('start');
    setError(null);
    try {
      const status = await api.startHarvest({
        ...baseRequest(),
        apiKey,
        maxBudgetUsd: capValue,
        confirmSpend: true,
      });
      setApiKey(''); // the server holds it in memory for this run; do not keep a copy in the page
      setConfirmSpend(false);
      onJobUpdate(status);
    } catch (err) {
      setError(msg(err));
    } finally {
      setBusy(null);
    }
  };

  const cancel = async () => {
    if (!job) return;
    setBusy('cancel');
    try {
      onJobUpdate(await api.cancelHarvest(job.jobId));
    } catch (err) {
      setError(msg(err));
    } finally {
      setBusy(null);
    }
  };

  const overCap = estimate !== null && capValid && estimate.estimatedTotalUsd > capValue;
  const apifyActorValid = provider !== 'apify' || actorId.trim().length > 0;
  const canStart = !running && busy === null && apiKey.trim().length > 0 && rootId.trim().length > 0 && capValid && apifyActorValid && confirmSpend;
  const pct = job && job.totalAccounts > 0 ? Math.min(100, Math.round(((job.processedAccounts + job.skippedCached) / job.totalAccounts) * 100)) : 0;

  return (
    <div className="tab-pane">
      <section className="card">
        <h3>Sample second-degree follows</h3>
        <p className="muted">
          Fetches who your friends follow, capped per account so cost stays predictable. Paid per request by your provider; always estimate first.
        </p>

        <div className="segmented wide" role="group" aria-label="Provider">
          <button className={provider === 'socialdata' ? 'on' : ''} onClick={() => setProvider('socialdata')}>
            SocialData
          </button>
          <button className={provider === 'apify' ? 'on' : ''} onClick={() => setProvider('apify')}>
            Apify
          </button>
        </div>

        <label className="field">
          <span className="field-head">
            <span>API key</span>
          </span>
          <input
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder={provider === 'socialdata' ? 'SocialData API key' : 'Apify API token'}
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
          />
          <small className="muted">Held in server memory for this run only — never saved to disk or to your browser.</small>
        </label>

        {provider === 'apify' && (
          <label className="field">
            <span className="field-head">
              <span>Apify Actor ID (required for following/followers)</span>
            </span>
            <input
              type="text"
              placeholder={`e.g. owner~following-scraper (default ${APIFY_DEFAULT_ACTOR_ID} scrapes tweets only)`}
              value={actorId}
              onChange={(e) => setActorId(e.target.value)}
            />
          </label>
        )}

        <div className="grid-2">
          <label className="field">
            <span className="field-head">
              <span>Root account ID</span>
            </span>
            <input
              type="text"
              placeholder={summary?.roots[0]?.id ?? 'numeric account id'}
              value={rootId}
              onChange={(e) => setRootId(e.target.value)}
            />
          </label>
          <label className="field">
            <span className="field-head">
              <span>Relation</span>
            </span>
            <select value={relation} onChange={(e) => setRelation(e.target.value as RelationType)}>
              <option value="friends">Following (friends)</option>
              <option value="followers">Followers</option>
            </select>
          </label>
        </div>

        <label className="field slider">
          <span className="field-head">
            <span>Sample per friend</span>
            <span className="field-value">{sampleLimit}</span>
          </span>
          <input type="range" min={20} max={1000} step={10} value={sampleLimit} onChange={(e) => setSampleLimit(Number(e.target.value))} />
        </label>

        <div className="grid-2">
          <label className="field">
            <span className="field-head">
              <span>Skip accounts &gt; N follows</span>
            </span>
            <input type="number" min={100} step={1000} value={maxFollows} onChange={(e) => setMaxFollows(Math.max(0, Number(e.target.value)))} />
          </label>
          <label className="field">
            <span className="field-head">
              <span>Refresh older than (days)</span>
            </span>
            <input type="number" min={0} step={1} value={refreshDays} onChange={(e) => setRefreshDays(Math.max(0, Number(e.target.value)))} />
          </label>
        </div>

        <label className="check">
          <input type="checkbox" checked={includeProfiles} onChange={(e) => setIncludeProfiles(e.target.checked)} />
          <span>Also look up missing profiles (bio, avatar, counts)</span>
        </label>

        <div className="btn-row">
          <button className="btn" disabled={busy !== null || !rootId.trim()} onClick={runEstimate}>
            {busy === 'estimate' ? <Loader2 size={14} className="spin" /> : null} Estimate cost
          </button>
        </div>

        {estimate && (
          <div className="estimate">
            <table>
              <tbody>
                <tr>
                  <td>Cached (skipped)</td>
                  <td>{estimate.skippedCachedAccounts.toLocaleString()} accounts</td>
                  <td className="num">$0.00</td>
                </tr>
                <tr>
                  <td>Uncached (to fetch)</td>
                  <td>{estimate.accountsToHarvest.toLocaleString()} accounts</td>
                  <td className="num">{money(estimate.estimatedProfileCostUsd + estimate.estimated2HopCostUsd)}</td>
                </tr>
                <tr className="sub">
                  <td colSpan={2}>↳ profile lookups ({estimate.accountsNeedingProfiles.toLocaleString()})</td>
                  <td className="num">{money(estimate.estimatedProfileCostUsd)}</td>
                </tr>
                <tr className="sub">
                  <td colSpan={2}>↳ 2-hop records (~{estimate.estimated2HopRecords.toLocaleString()})</td>
                  <td className="num">{money(estimate.estimated2HopCostUsd)}</td>
                </tr>
                <tr className="total">
                  <td colSpan={2}>Estimated total · ~{Math.max(1, Math.round(estimate.estimatedMinutes))} min</td>
                  <td className="num">{money(estimate.estimatedTotalUsd)}</td>
                </tr>
              </tbody>
            </table>
            {estimate.skippedMegaAccounts > 0 && <small className="muted">{estimate.skippedMegaAccounts} accounts skipped for exceeding the follow limit.</small>}
            {estimate.warnings.map((w, i) => (
              <Notice key={i} kind="warn">
                {w}
              </Notice>
            ))}
          </div>
        )}
      </section>

      <section className="card">
        <h3>Run harvest</h3>
        <label className="field">
          <span className="field-head">
            <span>Hard dollar cap (USD) — required</span>
          </span>
          <input type="number" min={0.01} step={0.5} value={cap} onChange={(e) => setCap(e.target.value)} aria-invalid={!capValid} />
          <small className="muted">The job stops itself the moment spend would exceed this amount.</small>
        </label>
        {overCap && <Notice kind="warn">Estimated total {money(estimate!.estimatedTotalUsd)} exceeds your cap — the run will stop partway.</Notice>}
        <label className="check">
          <input type="checkbox" checked={confirmSpend} onChange={(e) => setConfirmSpend(e.target.checked)} />
          <span>I understand this will spend real money on my {provider === 'socialdata' ? 'SocialData' : 'Apify'} account, up to the cap above.</span>
        </label>
        <div className="btn-row">
          <button className="btn primary" disabled={!canStart} onClick={start}>
            {busy === 'start' ? <Loader2 size={14} className="spin" /> : null} Start harvest
          </button>
        </div>

        {job && (
          <div className="job">
            <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
              <span style={{ width: `${pct}%` }} className={job.status === 'running' ? 'active' : ''} />
            </div>
            <div className="job-line">
              <span className={`status ${job.status}`}>{job.status.replace('_', ' ')}</span>
              <span>
                {(job.processedAccounts + job.skippedCached).toLocaleString()} / {job.totalAccounts.toLocaleString()} accounts
                {job.currentScreenName && running ? ` · @${job.currentScreenName}` : ''}
              </span>
            </div>
            <div className="job-line">
              <span>
                Spent {money(job.spentUsd)} of {money(job.maxBudgetUsd)} cap
              </span>
              <span>{job.fetchedEdges.toLocaleString()} edges</span>
            </div>
            {running && (
              <button className="btn danger" onClick={cancel} disabled={busy === 'cancel'}>
                {busy === 'cancel' ? <Loader2 size={14} className="spin" /> : <X size={14} />} Cancel
              </button>
            )}
            {job.error && <Notice kind="error">{job.error}</Notice>}
            {job.status === 'budget_stopped' && <Notice kind="warn">Stopped at the hard dollar cap. Already-fetched data was kept.</Notice>}
            {job.status === 'completed' && <Notice kind="ok">Harvest complete. The graph was refreshed.</Notice>}
            {job.warnings.map((w, i) => (
              <Notice key={i} kind="warn">
                {w}
              </Notice>
            ))}
          </div>
        )}
      </section>

      {error && <Notice kind="error">{error}</Notice>}
    </div>
  );
}

// ─────────────────────────── Tab 3: HAR & $0 proxy ───────────────────────────

function HarTab({ rootAccountId, embedding, onEmbeddingChange, onDatasetChanged }: DataSourcesModalProps) {
  const [root, setRoot] = useState(rootAccountId ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [draft, setDraft] = useState<EmbeddingSettings>(embedding);
  const [applied, setApplied] = useState(false);

  const importHar = useCallback(
    async (files: File[]) => {
      const file = files[0];
      if (!file) return;
      setBusy(true);
      setError(null);
      setResult(null);
      try {
        const harJson = await file.text();
        const trimmed = root.trim();
        const res = await api.importHar({ harJson, ...(trimmed ? { rootAccountId: trimmed } : {}) });
        setResult(res);
        onDatasetChanged({ importResult: res });
      } catch (err) {
        setError(msg(err));
      } finally {
        setBusy(false);
      }
    },
    [root, onDatasetChanged],
  );

  return (
    <div className="tab-pane">
      <section className="card">
        <h3>Capture Following pages with your own browser — $0</h3>
        <ol className="steps">
          <li>
            Log in to x.com, open the <strong>Following</strong> page of the account you want to map, then open DevTools (<kbd>F12</kbd>) → <strong>Network</strong>.
          </li>
          <li>Scroll the list to the bottom so every page loads (watch for “Following” requests). Do the same on a few friends’ Following pages for second-degree coverage.</li>
          <li>
            Right-click the request list → <strong>Save all as HAR with content</strong>, then drop the <code>.har</code> file below.
          </li>
        </ol>
        <label className="field">
          <span className="field-head">
            <span>Root account ID (optional)</span>
          </span>
          <input type="text" placeholder="numeric account id" value={root} onChange={(e) => setRoot(e.target.value)} />
        </label>
        {busy ? (
          <div className="dropzone busy">
            <Loader2 size={22} className="spin" /> Importing…
          </div>
        ) : (
          <DropZone accept=".har,application/json" label={<strong>Drop a .har file here, or click to browse</strong>} hint="Parsed locally; nothing is uploaded anywhere but your own server" onFiles={importHar} />
        )}
        {result && (
          <Notice kind="ok">
            Imported {result.importedAccounts.toLocaleString()} accounts and {result.importedRelations.toLocaleString()} relations.
            {result.warnings.map((w, i) => (
              <div key={i} className="muted">
                {w}
              </div>
            ))}
          </Notice>
        )}
        {error && <Notice kind="error">{error}</Notice>}
      </section>

      <section className="card">
        <h3>$0 Proxy clustering</h3>
        <p className="muted">
          When 2-hop data is missing, cluster accounts by bio and language instead. Select the <em>Bio &amp; Language Proxy</em> or <em>Hybrid</em> mode in the control panel.
        </p>
        <div className="radio-stack">
          <label className="check">
            <input
              type="radio"
              name="embedding"
              checked={!draft.enabled}
              onChange={() => {
                setDraft({ ...draft, enabled: false });
                setApplied(false);
              }}
            />
            <span>
              <strong>Built-in multilingual TF-IDF</strong> — no setup, runs on the server.
            </span>
          </label>
          <label className="check">
            <input
              type="radio"
              name="embedding"
              checked={draft.enabled}
              onChange={() => {
                setDraft({ ...draft, enabled: true });
                setApplied(false);
              }}
            />
            <span>
              <strong>Local OpenAI-compatible embeddings</strong> — e.g. Ollama or LM Studio.
            </span>
          </label>
        </div>
        {draft.enabled && (
          <div className="grid-2">
            <label className="field">
              <span className="field-head">
                <span>Embeddings URL</span>
              </span>
              <input
                type="url"
                value={draft.baseUrl}
                onChange={(e) => {
                  setDraft({ ...draft, baseUrl: e.target.value });
                  setApplied(false);
                }}
              />
            </label>
            <label className="field">
              <span className="field-head">
                <span>Model</span>
              </span>
              <input
                type="text"
                value={draft.model}
                onChange={(e) => {
                  setDraft({ ...draft, model: e.target.value });
                  setApplied(false);
                }}
              />
            </label>
          </div>
        )}
        <div className="btn-row">
          <button
            className="btn primary"
            disabled={draft.enabled && (!draft.baseUrl.trim() || !draft.model.trim())}
            onClick={() => {
              onEmbeddingChange({ ...draft, baseUrl: draft.baseUrl.trim(), model: draft.model.trim() });
              setApplied(true);
            }}
          >
            Apply
          </button>
          {applied && <span className="muted">Applied — graph will refresh.</span>}
        </div>
      </section>
    </div>
  );
}
