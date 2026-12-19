import { useMemo } from 'react';

interface DagViewNode {
  id: string;
  title: string;
  status?: string;
  provider?: string;
  dependencies: string[];
}

interface DagViewProps {
  nodes: DagViewNode[];
  onSelectNode?: (id: string) => void;
}

const NODE_W = 220;
const NODE_H = 72;
const COL_GAP = 64;
const ROW_GAP = 20;

export function DagView({ nodes, onSelectNode }: DagViewProps) {
  const layout = useMemo(() => {
    const levelMap = new Map<string, number>();
    const byId = new Map(nodes.map((n) => [n.id, n]));

    const computeLevel = (id: string, visiting = new Set<string>()): number => {
      const cached = levelMap.get(id);
      if (cached !== undefined) return cached;
      if (visiting.has(id)) return 0;
      visiting.add(id);
      const node = byId.get(id);
      if (!node || node.dependencies.length === 0) {
        levelMap.set(id, 0);
        return 0;
      }
      const lvl = Math.max(...node.dependencies.map((d) => computeLevel(d, new Set(visiting)))) + 1;
      levelMap.set(id, lvl);
      return lvl;
    };

    for (const n of nodes) computeLevel(n.id);

    const columns = new Map<number, DagViewNode[]>();
    for (const n of nodes) {
      const col = levelMap.get(n.id) ?? 0;
      const list = columns.get(col) ?? [];
      list.push(n);
      columns.set(col, list);
    }

    const positioned = new Map<string, { x: number; y: number; node: DagViewNode }>();
    let maxCol = 0;
    let maxRows = 1;
    for (const [col, colNodes] of columns.entries()) {
      maxCol = Math.max(maxCol, col);
      maxRows = Math.max(maxRows, colNodes.length);
      colNodes.forEach((node, rowIdx) => {
        positioned.set(node.id, {
          x: 24 + col * (NODE_W + COL_GAP),
          y: 24 + rowIdx * (NODE_H + ROW_GAP),
          node,
        });
      });
    }

    const edges: Array<{ x1: number; y1: number; x2: number; y2: number; key: string }> = [];
    for (const n of nodes) {
      const target = positioned.get(n.id);
      if (!target) continue;
      for (const depId of n.dependencies) {
        const src = positioned.get(depId);
        if (!src) continue;
        edges.push({
          key: `${depId}->${n.id}`,
          x1: src.x + NODE_W,
          y1: src.y + NODE_H / 2,
          x2: target.x,
          y2: target.y + NODE_H / 2,
        });
      }
    }

    return {
      positioned: [...positioned.values()],
      edges,
      width: Math.max(520, (maxCol + 1) * (NODE_W + COL_GAP) + 48),
      height: Math.max(160, maxRows * (NODE_H + ROW_GAP) + 48),
    };
  }, [nodes]);

  if (nodes.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-line p-6 text-center text-sm text-fg-muted">
        No task graph yet.
      </div>
    );
  }

  return (
    <div
      className="overflow-x-auto rounded-lg border border-line bg-surface bg-[radial-gradient(var(--color-line)_1px,transparent_1px)] [background-size:16px_16px]"
      role="region"
      aria-label="Task Dependency Graph"
    >
      <svg
        width={layout.width}
        height={layout.height}
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        className="block"
      >
        <defs>
          <marker
            id="dag-arrow"
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="5"
            markerHeight="5"
            orient="auto-start-reverse"
          >
            <path d="M 0 0 L 10 5 L 0 10 z" fill="var(--color-fg-subtle)" />
          </marker>
        </defs>

        {layout.edges.map((e) => {
          const midX = (e.x1 + e.x2) / 2;
          return (
            <path
              key={e.key}
              d={`M ${e.x1} ${e.y1} C ${midX} ${e.y1}, ${midX} ${e.y2}, ${e.x2 - 2} ${e.y2}`}
              fill="none"
              stroke="var(--color-line-strong)"
              strokeWidth={1.25}
              markerEnd="url(#dag-arrow)"
            />
          );
        })}

        {layout.positioned.map(({ x, y, node }) => {
          const tone = statusTone(node.status);
          return (
            <g
              key={node.id}
              transform={`translate(${x}, ${y})`}
              onClick={() => onSelectNode?.(node.id)}
              className={onSelectNode ? 'cursor-pointer' : undefined}
              role={onSelectNode ? 'button' : undefined}
              aria-label={
                onSelectNode
                  ? `${node.id}: ${node.title}${node.status ? ` (${node.status.replace(/_/g, ' ')})` : ''}`
                  : undefined
              }
              tabIndex={onSelectNode ? 0 : undefined}
              onKeyDown={(e) => {
                if ((e.key === 'Enter' || e.key === ' ') && onSelectNode) {
                  e.preventDefault();
                  onSelectNode(node.id);
                }
              }}
            >
              <title>{node.title}</title>
              <rect
                width={NODE_W}
                height={NODE_H}
                rx={6}
                fill="var(--color-canvas)"
                stroke="var(--color-line-strong)"
                strokeWidth={1}
              />
              <circle cx={14} cy={20} r={3} fill={tone} />
              <text
                x={24}
                y={24}
                fill="var(--color-fg-subtle)"
                fontSize={11}
                fontFamily="var(--font-mono)"
              >
                {(() => {
                  const meta = `${node.id} · ${node.provider ?? 'auto'}`;
                  return meta.length > 26 ? `${meta.slice(0, 25)}…` : meta;
                })()}
              </text>
              <text
                x={12}
                y={46}
                fill="var(--color-fg)"
                fontSize={13}
                fontWeight={500}
                fontFamily="var(--font-sans)"
              >
                {node.title.length > 28 ? `${node.title.slice(0, 26)}…` : node.title}
              </text>
              {node.status && (
                <text x={12} y={62} fill="var(--color-fg-muted)" fontSize={11}>
                  {node.status.replace(/_/g, ' ')}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

function statusTone(status: string | undefined): string {
  if (status === 'done') return 'var(--color-ok)';
  if (status === 'running' || status === 'leased' || status === 'integration')
    return 'var(--color-run)';
  if (status === 'blocked' || status === 'review') return 'var(--color-warn)';
  if (status === 'failed' || status === 'cancelled') return 'var(--color-bad)';
  return 'var(--color-idle)';
}
