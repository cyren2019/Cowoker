import { useEffect, useRef, useState } from 'react';
import {
  Background,
  Controls,
  ReactFlow,
  addEdge,
  useEdgesState,
  useNodesState,
  type Connection,
  type Edge,
  type Node,
} from '@xyflow/react';
import type { Graph, Run } from './types';

const STATUS_COLOR: Record<string, string> = {
  '': '#94a3b8',
  blocked: '#94a3b8',
  ready: '#d97706',
  running: '#2563eb',
  waiting_external: '#7c3aed',
  done: '#16a34a',
  failed: '#dc2626',
  skipped: '#cbd5e1',
  cancelled: '#64748b',
};

interface Props {
  graph: Graph;
  run: Run | null;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  onChange: (graph: Graph) => void;
}

export function PipelineCanvas({ graph, run, selectedId, onSelect, onChange }: Props) {
  const [nodes, setNodes, onNodesChange] = useNodesState<Node>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  const [dirty, setDirty] = useState(false);
  const removedNodes = useRef<Set<string>>(new Set());

  const graphSignature = JSON.stringify(graph);
  const runNodesSignature = JSON.stringify(run?.state.nodes ?? {});

  useEffect(() => {
    const nextNodes: Node[] = graph.nodes.map((node, index) => {
      const status = run?.state.nodes[node.id]?.status ?? '';
      return {
        id: node.id,
        position: node.position ?? {
          x: 80 + (index % 4) * 230,
          y: 80 + Math.floor(index / 4) * 150,
        },
        data: {
          label: `${node.name ?? node.id}${status ? ` · ${status}` : ''}`,
        },
        style: {
          border: `2px solid ${STATUS_COLOR[status] ?? STATUS_COLOR['']}`,
          borderRadius: 8,
          background: '#ffffff',
          width: 190,
          padding: 8,
          boxShadow: selectedId === node.id ? '0 0 0 3px #bfdbfe' : undefined,
        },
      };
    });

    const nextEdges: Edge[] = graph.nodes.flatMap((node) =>
      (node.deps ?? []).map((dep) => ({
        id: `${dep}->${node.id}`,
        source: dep,
        target: node.id,
        animated: run?.state.nodes[node.id]?.status === 'running',
      })),
    );

    setNodes(nextNodes);
    setEdges(nextEdges);
    setDirty(false);
  }, [graphSignature, runNodesSignature, run?.id, selectedId, setNodes, setEdges]);

  const dependsOn = (from: string, needle: string): boolean => {
    const seen = new Set<string>();
    const stack = [from];
    while (stack.length) {
      const id = stack.pop() as string;
      if (id === needle) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      const node = graph.nodes.find((item) => item.id === id);
      for (const dep of node?.deps ?? []) stack.push(dep);
    }
    return false;
  };

  const handleConnect = (connection: Connection): void => {
    if (!connection.source || !connection.target || connection.source === connection.target) {
      return;
    }
    const target = graph.nodes.find((node) => node.id === connection.target);
    if (!target || (target.deps ?? []).includes(connection.source)) return;
    // A branch node's out-edges come from its pass/fail mapping in the
    // inspector, so a free-drawn edge would create an unmapped target.
    if (graph.nodes.find((node) => node.id === connection.source)?.type === 'branch') return;
    if (dependsOn(connection.source, connection.target)) return;

    setEdges((current) =>
      addEdge(
        { ...connection, id: `${connection.source}->${connection.target}` },
        current,
      ),
    );
    onChange({
      nodes: graph.nodes.map((node) =>
        node.id === connection.target
          ? { ...node, deps: [...(node.deps ?? []), connection.source as string] }
          : node,
      ),
    });
  };

  const applyNodeRemovals = (ids: string[]): void => {
    if (!ids.length) return;
    for (const id of ids) removedNodes.current.add(id);
    const removed = new Set(ids);
    onChange({
      nodes: graph.nodes
        .filter((node) => !removed.has(node.id))
        .map((node) => ({
          ...node,
          deps: (node.deps ?? []).filter((dep) => !removed.has(dep)),
        })),
    });
    if (selectedId && removed.has(selectedId)) onSelect(null);
  };

  const applyEdgeRemovals = (edgeIds: string[]): void => {
    if (!edgeIds.length) return;
    const removed = new Set(edgeIds);
    const deletedNodes = removedNodes.current;
    onChange({
      nodes: graph.nodes
        .filter((node) => !deletedNodes.has(node.id))
        .map((node) => ({
          ...node,
          deps: (node.deps ?? []).filter((dep) => !removed.has(`${dep}->${node.id}`)),
        })),
    });
  };

  return (
    <div className="canvas">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        onNodesChange={(changes) => {
          onNodesChange(changes);
          applyNodeRemovals(
            changes.filter((change) => change.type === 'remove').map((change) => change.id),
          );
          if (changes.some((change) => change.type === 'position')) setDirty(true);
        }}
        onEdgesChange={(changes) => {
          onEdgesChange(changes);
          applyEdgeRemovals(
            changes.filter((change) => change.type === 'remove').map((change) => change.id),
          );
        }}
        onConnect={handleConnect}
        onNodeClick={(_event, node) => onSelect(node.id)}
        onPaneClick={() => onSelect(null)}
        onNodeDragStop={(_event, node) => {
          setDirty(false);
          onChange({
            nodes: graph.nodes.map((item) =>
              item.id === node.id ? { ...item, position: node.position } : item,
            ),
          });
        }}
        fitView
        minZoom={0.3}
        maxZoom={1.6}
        proOptions={{ hideAttribution: true }}
      >
        <Background gap={16} />
        <Controls />
      </ReactFlow>
      {dirty && <span className="canvas-hint">松手后保存位置</span>}
    </div>
  );
}
