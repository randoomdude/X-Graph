import { useMemo, useState } from 'react';
import {
  ChevronLeft,
  Database,
  Download,
  Layers,
  Loader2,
  Network,
  RotateCcw,
  Search,
  SlidersHorizontal,
} from 'lucide-react';
import { CLASSIC_PRESET } from '../../shared/constants';
import type { EdgeWeighting, GraphMode } from '../../shared/types';
import type { ExportSize } from '../graph/pngExporter';
import type { Fa2Speed, RenderGraph } from '../graph/layoutController';

export interface ControlSettings {
  mode: GraphMode;
  edgeWeighting: EdgeWeighting;
  topN: number;
  maxFriendRank: number;
  maxFriendRatio: number;
  mutualsOnly: boolean;
  louvainResolution: number;
  speed: Fa2Speed;
  showAvatars: boolean;
  showRings: boolean;
  exportSize: ExportSize;
}

export const DEFAULT_SETTINGS: ControlSettings = {
  mode: '2hop-friends',
  edgeWeighting: 'raw',
  topN: CLASSIC_PRESET.topN,
  maxFriendRank: CLASSIC_PRESET.maxFriendRank,
  maxFriendRatio: CLASSIC_PRESET.maxFriendRatio,
  mutualsOnly: CLASSIC_PRESET.mutualsOnly,
  louvainResolution: CLASSIC_PRESET.louvainResolution,
  speed: '1x',
  showAvatars: true,
  showRings: true,
  exportSize: 4096,
};

const MODES: Array<{ value: GraphMode; label: string }> = [
  { value: '2hop-friends', label: '2-Hop Following (Classic)' },
  { value: '2hop-followers', label: '2-Hop Followers' },
  { value: 'bio-proxy', label: 'Bio & Language Proxy ($0)' },
  { value: 'hybrid', label: 'Hybrid' },
];
const WEIGHTINGS: Array<{ value: EdgeWeighting; label: string }> = [
  { value: 'raw', label: 'Raw Overlap' },
  { value: 'jaccard', label: 'Jaccard' },
  { value: 'cosine', label: 'Cosine' },
  { value: 'idf', label: 'IDF' },
];
const SPEEDS: Fa2Speed[] = ['0x', '1x', '2x', '4x', '8x'];
const EXPORT_SIZES: ExportSize[] = [2048, 4096, 8192];
const LEGEND_LIMIT = 14;

interface SliderProps {
  label: string;
  hint?: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (v: number) => void;
  format?: (v: number) => string;
}

function Slider({ label, hint, value, min, max, step, onChange, format }: SliderProps) {
  return (
    <label className="field slider" title={hint}>
      <span className="field-head">
        <span>{label}</span>
        <span className="field-value">{format ? format(value) : value}</span>
      </span>
      <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} />
    </label>
  );
}

function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="toggle">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span className="toggle-track" aria-hidden />
      <span>{label}</span>
    </label>
  );
}

export interface ControlPanelProps {
  settings: ControlSettings;
  onChange: (patch: Partial<ControlSettings>) => void;
  graph: RenderGraph | null;
  /** Bumped whenever communities were recomputed (keeps the legend fresh). */
  graphVersion: number;
  building: boolean;
  roots: Array<{ id: string; screenName: string }>;
  rootId: string | null;
  onRootChange: (id: string) => void;
  focusCommunity: number | null;
  onFocusCommunity: (id: number | null) => void;
  onFlyTo: (index: number) => void;
  onReset: () => void;
  onExport: () => void;
  exportProgress: { fraction: number; label: string } | null;
  onOpenDataSources: () => void;
}

export function ControlPanel(props: ControlPanelProps) {
  const { settings, onChange, graph, building, roots, rootId, focusCommunity } = props;
  const [collapsed, setCollapsed] = useState(false);
  const [query, setQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [highlight, setHighlight] = useState(0);

  const matches = useMemo(() => {
    const q = query.trim().replace(/^@/, '').toLowerCase();
    if (!graph || q.length === 0) return [];
    const starts: number[] = [];
    const contains: number[] = [];
    for (const n of graph.nodes) {
      const handle = n.screenName.toLowerCase();
      if (handle.startsWith(q)) starts.push(n.index);
      else if (handle.includes(q) || n.name.toLowerCase().includes(q)) contains.push(n.index);
      if (starts.length >= 8) break;
    }
    return [...starts, ...contains].slice(0, 8);
  }, [graph, query]);

  const pick = (index: number) => {
    props.onFlyTo(index);
    setQuery('');
    setSearchOpen(false);
  };

  const stats = graph?.payload.stats;
  const coverage = stats
    ? settings.mode === 'bio-proxy'
      ? `Bio ${Math.round(stats.bioCoverageRatio * 100)}%`
      : `2-Hop ${Math.round(stats.twoHopCoverageRatio * 100)}%`
    : null;

  if (collapsed) {
    return (
      <button className="panel-fab" onClick={() => setCollapsed(false)} aria-label="Open controls" title="Open controls">
        <SlidersHorizontal size={18} />
      </button>
    );
  }

  const legend = graph ? graph.communities.slice(0, LEGEND_LIMIT) : [];
  const legendMore = graph ? Math.max(0, graph.communities.length - LEGEND_LIMIT) : 0;
  const exporting = props.exportProgress !== null;

  return (
    <aside className="glass control-panel" data-version={props.graphVersion}>
      <header className="panel-head">
        <span className="brand">
          <Network size={16} /> X-Graph
        </span>
        <button className="icon-btn" onClick={() => setCollapsed(true)} aria-label="Collapse controls" title="Collapse">
          <ChevronLeft size={16} />
        </button>
      </header>

      <div className="search">
        <Search size={14} className="search-icon" />
        <input
          type="text"
          placeholder="Search @handle…"
          value={query}
          disabled={!graph}
          onChange={(e) => {
            setQuery(e.target.value);
            setSearchOpen(true);
            setHighlight(0);
          }}
          onFocus={() => setSearchOpen(true)}
          onBlur={() => setTimeout(() => setSearchOpen(false), 120)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setHighlight((h) => Math.min(h + 1, matches.length - 1));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setHighlight((h) => Math.max(h - 1, 0));
            } else if (e.key === 'Enter' && matches[highlight] !== undefined) {
              pick(matches[highlight]);
            } else if (e.key === 'Escape') {
              setSearchOpen(false);
            }
          }}
        />
        {searchOpen && matches.length > 0 && graph && (
          <ul className="autocomplete" role="listbox">
            {matches.map((idx, i) => {
              const n = graph.nodes[idx];
              return (
                <li
                  key={n.id}
                  role="option"
                  aria-selected={i === highlight}
                  className={i === highlight ? 'active' : ''}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    pick(idx);
                  }}
                  onMouseEnter={() => setHighlight(i)}
                >
                  <span className="swatch" style={{ background: n.color }} />
                  <span className="ac-handle">@{n.screenName}</span>
                  <span className="ac-name">{n.name}</span>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="stat-pill" aria-live="polite">
        {building ? (
          <>
            <Loader2 size={13} className="spin" /> Building graph…
          </>
        ) : stats && graph ? (
          <>
            {graph.nodes.length.toLocaleString()} nodes · {graph.edgeCount.toLocaleString()} edges · {coverage}
          </>
        ) : (
          'No graph yet'
        )}
      </div>

      {roots.length > 1 && (
        <label className="field">
          <span className="field-head">
            <span>Root account</span>
          </span>
          <select value={rootId ?? ''} onChange={(e) => props.onRootChange(e.target.value)}>
            {roots.map((r) => (
              <option key={r.id} value={r.id}>
                @{r.screenName}
              </option>
            ))}
          </select>
        </label>
      )}

      <div className="field">
        <span className="field-head">
          <span>Layout speed</span>
        </span>
        <div className="segmented" role="group" aria-label="Layout speed">
          {SPEEDS.map((s) => (
            <button key={s} className={settings.speed === s ? 'on' : ''} onClick={() => onChange({ speed: s })}>
              {s}
            </button>
          ))}
        </div>
      </div>

      <label className="field">
        <span className="field-head">
          <span>Mode</span>
        </span>
        <select value={settings.mode} onChange={(e) => onChange({ mode: e.target.value as GraphMode })}>
          {MODES.map((m) => (
            <option key={m.value} value={m.value}>
              {m.label}
            </option>
          ))}
        </select>
      </label>

      <div className="field">
        <span className="field-head">
          <span>Edge weighting</span>
        </span>
        <div className="segmented wrap" role="group" aria-label="Edge weighting">
          {WEIGHTINGS.map((w) => (
            <button
              key={w.value}
              className={settings.edgeWeighting === w.value ? 'on' : ''}
              onClick={() => onChange({ edgeWeighting: w.value })}
            >
              {w.label}
            </button>
          ))}
        </div>
      </div>

      <Slider label="Top N" hint="Strongest connections kept per account" value={settings.topN} min={5} max={200} step={5} onChange={(v) => onChange({ topN: v })} />
      <Slider
        label="Max friend rank"
        hint="Only friends ranked this high by overlap are expanded"
        value={settings.maxFriendRank}
        min={1}
        max={100}
        step={1}
        onChange={(v) => onChange({ maxFriendRank: v })}
      />
      <Slider
        label="Max friend ratio"
        hint="Percent of strongest overlap required (0 disables)"
        value={settings.maxFriendRatio}
        min={0}
        max={95}
        step={5}
        format={(v) => (v === 0 ? 'off' : `${v}%`)}
        onChange={(v) => onChange({ maxFriendRatio: v })}
      />
      <Slider
        label="Louvain resolution"
        hint="Higher = more, smaller communities"
        value={settings.louvainResolution}
        min={0.2}
        max={3}
        step={0.1}
        format={(v) => v.toFixed(1)}
        onChange={(v) => onChange({ louvainResolution: v })}
      />

      <div className="toggles">
        <Toggle label="Mutuals only" checked={settings.mutualsOnly} onChange={(v) => onChange({ mutualsOnly: v })} />
        <Toggle label="Avatars" checked={settings.showAvatars} onChange={(v) => onChange({ showAvatars: v })} />
        <Toggle label="Community rings" checked={settings.showRings} onChange={(v) => onChange({ showRings: v })} />
      </div>

      <div className="btn-row">
        <button className="btn" onClick={props.onReset} title="Reset sliders to the Classic preset and re-run the layout">
          <RotateCcw size={14} /> Reset
        </button>
        <button className="btn" onClick={props.onOpenDataSources}>
          <Database size={14} /> Data Sources
        </button>
      </div>

      <div className="export-row">
        <select
          value={settings.exportSize}
          onChange={(e) => onChange({ exportSize: Number(e.target.value) as ExportSize })}
          aria-label="PNG export size"
          disabled={exporting}
        >
          {EXPORT_SIZES.map((s) => (
            <option key={s} value={s}>
              {s}px
            </option>
          ))}
        </select>
        <button className="btn primary grow" onClick={props.onExport} disabled={!graph || exporting}>
          {exporting ? <Loader2 size={14} className="spin" /> : <Download size={14} />}
          {exporting ? `${props.exportProgress!.label} ${Math.round(props.exportProgress!.fraction * 100)}%` : 'Export PNG'}
        </button>
      </div>

      {legend.length > 0 && (
        <div className="legend">
          <div className="field-head">
            <span>
              <Layers size={12} /> Communities
            </span>
            {focusCommunity !== null && (
              <button className="link-btn" onClick={() => props.onFocusCommunity(null)}>
                clear
              </button>
            )}
          </div>
          <div className="pills">
            {legend.map((c) => (
              <button
                key={c.id}
                className={`pill${focusCommunity === c.id ? ' on' : ''}`}
                style={{ ['--pill' as string]: c.color }}
                onClick={() => props.onFocusCommunity(focusCommunity === c.id ? null : c.id)}
                title={`${c.label} · ${c.size} accounts`}
              >
                <span className="swatch" style={{ background: c.color }} />
                {c.size.toLocaleString()}
              </button>
            ))}
            {legendMore > 0 && <span className="pill more">+{legendMore}</span>}
          </div>
        </div>
      )}
    </aside>
  );
}
