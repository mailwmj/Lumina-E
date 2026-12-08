// Floor measurement: a minimal controlled <ReactFlow> with the same node
// count/positions/edges as the fixture, empty-div nodes and straight edges.
// It never mounts Canvas.tsx, so it isolates React Flow's own per-frame cost.
// Bench-only.
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ReactFlow,
  ReactFlowProvider,
  applyEdgeChanges,
  applyNodeChanges,
  type Edge,
  type EdgeChange,
  type Node,
  type NodeChange,
} from '@xyflow/react';
import { installBenchApi } from '../benchApi';
import type { BenchFixture } from '../fixtures';
import { CANVAS_VIRTUALIZATION_NODE_THRESHOLD } from '@/features/canvas/application/canvasNodeSelectors';
import { BenchFlowControls } from '../BenchFlowControls';
import { FloorEdge, nodeTypes } from './nodes';

interface FloorFlowProps {
  fixture: BenchFixture;
  routing: string;
}

function createNodes(fixture: BenchFixture): Node[] {
  return fixture.nodes.map((node) => ({
    id: node.id,
    type: node.type,
    position: node.position,
    data: {},
    width: typeof node.width === 'number' ? node.width : undefined,
    height: typeof node.height === 'number' ? node.height : undefined,
    style: node.style,
  }));
}

function createEdges(fixture: BenchFixture): Edge[] {
  return fixture.edges.map((edge) => ({
    id: edge.id,
    source: edge.source,
    target: edge.target,
    sourceHandle: edge.sourceHandle,
    targetHandle: edge.targetHandle,
    type: 'straight',
  }));
}

function FloorFlowInner({ fixture, routing }: FloorFlowProps) {
  const [nodes, setNodes] = useState<Node[]>(() => createNodes(fixture));
  const [edges, setEdges] = useState<Edge[]>(() => createEdges(fixture));
  const nodesRef = useRef(nodes);
  const edgesRef = useRef(edges);
  nodesRef.current = nodes;
  edgesRef.current = edges;

  const onNodesChange = useCallback((changes: NodeChange<Node>[]) => {
    setNodes((current) => applyNodeChanges(changes, current));
  }, []);
  const onEdgesChange = useCallback((changes: EdgeChange<Edge>[]) => {
    setEdges((current) => applyEdgeChanges(changes, current));
  }, []);

  useEffect(() => {
    const api = installBenchApi({
      fixture,
      floor: true,
      routing,
      getNodes: () => nodesRef.current,
      getEdges: () => edgesRef.current,
    });
    let cancelled = false;
    const check = () => {
      if (cancelled) return;
      if (document.querySelectorAll('.react-flow__node').length >= fixture.nodes.length) {
        window.setTimeout(() => {
          api.ready = true;
        }, 250);
        return;
      }
      window.setTimeout(check, 60);
    };
    window.setTimeout(check, 120);
    return () => {
      cancelled = true;
    };
  }, [fixture, routing]);

  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      onNodesChange={onNodesChange}
      onEdgesChange={onEdgesChange}
      nodeTypes={nodeTypes}
      edgeTypes={{ straight: FloorEdge }}
      minZoom={0.1}
      maxZoom={5}
      defaultViewport={fixture.viewport}
      multiSelectionKeyCode="Shift"
      selectionKeyCode={null}
      deleteKeyCode={null}
      onlyRenderVisibleElements={fixture.nodes.length > CANVAS_VIRTUALIZATION_NODE_THRESHOLD}
      proOptions={{ hideAttribution: true }}
    >
      <BenchFlowControls />
    </ReactFlow>
  );
}

export function FloorFlow(props: FloorFlowProps) {
  return (
    <ReactFlowProvider>
      <div style={{ width: '100vw', height: '100vh' }}>
        <FloorFlowInner {...props} />
      </div>
    </ReactFlowProvider>
  );
}
