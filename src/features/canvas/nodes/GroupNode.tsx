import { memo } from 'react';

import { useTranslation } from 'react-i18next';
import { workflowSlot } from '@/features/canvas/application/imageResultPlacement';
import { useCanvasStore } from '@/stores/canvasStore';
import { CANVAS_NODE_TYPES } from '@/features/canvas/domain/canvasNodes';
import { NodeResizeHandle } from '@/features/canvas/ui/NodeResizeHandle';
import { resolveNodeSurfaceStateClass } from '@/features/canvas/ui/nodeSurfaceStyles';
import { type GroupNodeData } from '@/features/canvas/domain/canvasNodes';

type GroupNodeProps = {
  id: string;
  data: GroupNodeData;
  selected?: boolean;
};

function ShotFrame({ id, data }: GroupNodeProps) {
  const { t } = useTranslation();
  const hasImage = useCanvasStore(({ nodes }) => nodes.some(n => n.parentId === id && n.type === CANVAS_NODE_TYPES.exportImage));
  const hasVideo = useCanvasStore(({ nodes }) => nodes.some(n => n.parentId === id && n.type === CANVAS_NODE_TYPES.exportVideo));
  const slots = [
    { rect: !hasImage && workflowSlot(data.workflowImageSlot), title: t('nodeToolbar.candidates') },
    { rect: !hasVideo && workflowSlot(data.workflowVideoSlot), title: t('nodeToolbar.film') },
  ];
  return <>
    <div className="pointer-events-none absolute inset-x-9 top-4 flex items-center gap-3 text-xl font-semibold text-text-dark">
      <span className="h-5 w-1 shrink-0 rounded-full bg-accent" />
      <span className="truncate">{data.displayName || data.label}</span>
    </div>
    {slots.map(({ rect, title }) => rect && (
      <div
        key={title}
        className="pointer-events-none absolute grid place-items-center rounded-[var(--node-radius)] border border-dashed border-[var(--ui-border-strong)] text-base text-text-muted"
        style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
      >
        {title}
      </div>
    ))}
  </>;
}

export const GroupNode = memo(({ id, data, selected }: GroupNodeProps) => {
  return (
    <div
      className={`group relative h-full w-full overflow-visible rounded-[var(--node-radius)] border ${resolveNodeSurfaceStateClass(selected)}`}
      style={{
        backgroundColor: 'var(--group-node-bg)',
      }}
    >
      {data.workflowGroup === true && <ShotFrame id={id} data={data} />}
      <NodeResizeHandle minWidth={220} minHeight={140}
        maxWidth={data.workflowGroup ? 16000 : 2200} maxHeight={data.workflowGroup ? 8000 : 1600}
      />
    </div>
  );
});

GroupNode.displayName = 'GroupNode';
