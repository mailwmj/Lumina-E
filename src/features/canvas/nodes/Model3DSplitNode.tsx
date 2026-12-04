import { CanvasHandle as Handle } from '../ui/CanvasHandle';
import { memo, useEffect, useMemo } from 'react';
import { Position, type NodeProps } from '@xyflow/react';
import { useTranslation } from 'react-i18next';
import { UiButton, UiSelect } from '@/components/ui';
import { Blocks } from '@/components/ui/icons';
import type { Model3dSplitNodeData } from '@/features/canvas/domain/canvasNodes';
import { listManagedModel3dSplitModels, resolveManagedModel3dSplitModel, useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { NODE_CONTROL_CHIP_CLASS, NODE_CONTROL_ICON_CLASS, NODE_CONTROL_PRIMARY_BUTTON_CLASS } from '@/features/canvas/ui/nodeControlStyles';
import { resolveNodeSurfaceStateClass } from '@/features/canvas/ui/nodeSurfaceStyles';
import { useCanvasStore } from '@/stores/canvasStore';

type Model3DSplitNodeProps = NodeProps & { id: string; data: Model3dSplitNodeData; selected?: boolean };

/** Minimal shell for L3-2 (creation + single model3d input); full split execution lands in L3-5. */
export const Model3DSplitNode = memo(({ id, data, selected }: Model3DSplitNodeProps) => {
  const { t } = useTranslation();
  const setSelectedNode = useCanvasStore((s) => s.setSelectedNode);
  const updateNodeData = useCanvasStore((s) => s.updateNodeData);
  const updateNodeDataWithoutHistory = useCanvasStore((s) => s.updateNodeDataWithoutHistory);
  const managedModels = useManagedCatalogStore((s) => s.models);

  const splitModels = useMemo(() => listManagedModel3dSplitModels(managedModels), [managedModels]);
  const selectedModel = useMemo(() => resolveManagedModel3dSplitModel(managedModels, data.model), [data.model, managedModels]);

  useEffect(() => {
    if (selectedModel && data.model !== selectedModel.id) {
      updateNodeDataWithoutHistory(id, { model: selectedModel.id });
    }
  }, [data.model, id, selectedModel, updateNodeDataWithoutHistory]);

  const dropdownOptions = useMemo(() => splitModels.map((m) => ({ value: m.id, label: m.displayName })), [splitModels]);

  return (
    <div
      onClick={() => setSelectedNode(id)}
      className={`group relative flex w-[320px] flex-col gap-2 overflow-visible rounded-[var(--node-radius)] border bg-surface-dark/90 p-2 transition-colors duration-150 ${resolveNodeSurfaceStateClass(selected)}`}
    >
      <Handle type="target" id="target" position={Position.Left} />
      <Handle type="source" id="source" position={Position.Right} />
      <div className="flex h-8 items-center gap-1.5 px-0.5">
        <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-text-dark">
          <Blocks className="h-3.5 w-3.5 text-text-muted" />{t('model3d.split.title')}
        </span>
        {selectedModel ? (
          <div className="nodrag nowheel min-w-0 max-w-[120px]" onClick={(e) => e.stopPropagation()}>
            <UiSelect
              aria-label={t('model3d.split.selectModel')} value={selectedModel.id}
              className="nodrag nowheel !h-6 !rounded-[6px] !px-1.5 font-mono !text-[10px]"
              onChange={(e) => updateNodeData(id, { model: e.target.value })}
            >
              {dropdownOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </UiSelect>
          </div>
        ) : (
          <UiButton type="button" variant="muted" size="sm" disabled className={`nodrag nowheel min-w-0 shrink truncate ${NODE_CONTROL_CHIP_CLASS}`}>
            {t('model3d.split.noModel')}
          </UiButton>
        )}
        <div className="ml-auto" />
        <UiButton type="button" variant="primary" disabled className={`nodrag nowheel shrink-0 ${NODE_CONTROL_PRIMARY_BUTTON_CLASS}`}>
          <Blocks className={NODE_CONTROL_ICON_CLASS} />{t('model3d.split.action')}
        </UiButton>
      </div>
    </div>
  );
});

Model3DSplitNode.displayName = 'Model3DSplitNode';
