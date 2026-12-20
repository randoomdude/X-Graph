import { useState } from 'react';
import { ExternalLink, X } from 'lucide-react';
import { avatarUrl } from '../api/client';
import type { RenderGraph } from '../graph/layoutController';

export interface AccountSidebarProps {
  graph: RenderGraph;
  /** Index of the selected node. */
  index: number;
  onClose: () => void;
  onSelectNeighbor: (index: number) => void;
}

const NEIGHBOR_LIMIT = 15;

function compact(n: number): string {
  return Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(n);
}

function coverageTone(c: number): 'good' | 'mid' | 'low' {
  return c >= 0.75 ? 'good' : c >= 0.35 ? 'mid' : 'low';
}

export function AccountSidebar({ graph, index, onClose, onSelectNeighbor }: AccountSidebarProps) {
  const node = graph.nodes[index];
  const [failedId, setFailedId] = useState<string | null>(null);
  if (!node) return null;
  const community = graph.communities[node.community];
  const neighbors = graph.neighbors[index].slice(0, NEIGHBOR_LIMIT);
  const weights = graph.neighborWeights[index];
  const coverage = Math.max(0, Math.min(1, node.overlapCoverage));

  return (
    <aside className="glass account-sidebar" aria-label={`Account details for @${node.screenName}`}>
      <button className="icon-btn close" onClick={onClose} aria-label="Close details">
        <X size={16} />
      </button>

      <div className="acct-head">
        <div className="acct-avatar" style={{ borderColor: node.color }}>
          {failedId !== node.id && node.hasAvatar ? (
            <img src={avatarUrl(node.id)} alt="" onError={() => setFailedId(node.id)} />
          ) : (
            <span>{(node.name || node.screenName).slice(0, 1).toUpperCase()}</span>
          )}
        </div>
        <div className="acct-titles">
          <h2>{node.name}</h2>
          <a href={`https://x.com/${encodeURIComponent(node.screenName)}`} target="_blank" rel="noopener noreferrer">
            @{node.screenName} <ExternalLink size={12} />
          </a>
        </div>
      </div>

      {node.bio && <p className="acct-bio">{node.bio}</p>}

      <dl className="acct-stats">
        <div>
          <dt>Followers</dt>
          <dd>{compact(node.followersCount)}</dd>
        </div>
        <div>
          <dt>Following</dt>
          <dd>{compact(node.friendsCount)}</dd>
        </div>
        <div>
          <dt>Links</dt>
          <dd>{node.degree}</dd>
        </div>
      </dl>

      <div className="acct-tags">
        {community && (
          <span className="tag" style={{ ['--pill' as string]: community.color }}>
            <span className="swatch" style={{ background: community.color }} />
            {community.label} · {community.size.toLocaleString()}
          </span>
        )}
        <span className={`tag coverage ${coverageTone(coverage)}`} title="Share of this account's follows that were harvested">
          Overlap coverage {Math.round(coverage * 100)}%
        </span>
        {node.isRoot && <span className="tag">Root</span>}
      </div>

      <h3 className="section-title">Top connections</h3>
      {neighbors.length === 0 ? (
        <p className="muted">No connections in this graph.</p>
      ) : (
        <ul className="neighbors">
          {neighbors.map((nbIdx, i) => {
            const nb = graph.nodes[nbIdx];
            return (
              <li key={nb.id}>
                <button onClick={() => onSelectNeighbor(nbIdx)}>
                  <span className="swatch" style={{ background: nb.color }} />
                  <span className="nb-text">
                    <span className="nb-handle">@{nb.screenName}</span>
                    <span className="nb-name">{nb.name}</span>
                  </span>
                  <span className="nb-bar" aria-hidden>
                    <span style={{ width: `${Math.round(weights[i] * 100)}%`, background: nb.color }} />
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </aside>
  );
}
