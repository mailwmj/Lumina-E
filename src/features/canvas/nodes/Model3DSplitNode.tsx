import { CanvasHandle as Handle } from '../ui/CanvasHandle';
import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { Position, type NodeProps } from '@xyflow/react';
import { useTranslation } from 'react-i18next';
import { UiButton, UiSelect, UiTooltip } from '@/components/ui';
import { Blocks, Loader2 } from '@/components/ui/icons';
import type { Model3dSplitNodeData } from '@/features/canvas/domain/canvasNodes';
import {
  MODEL3D_SPLIT_BLOCKED_I18N,
  MODEL3D_SPLIT_NODE_WIDTH,
  formatModel3dSplitError,
  resolveModel3dSplitSourceState,
  runModel3dSplitNode,
} from '@/features/canvas/application/model3dSplitRun';
import { listManagedModel3dSplitModels, resolveManagedModel3dSplitModel, useManagedCatalogStore } from '@/features/managed/managedCatalogStore';
import { NODE_CONTROL_CHIP_CLASS, NODE_CONTROL_ICON_CLASS, NODE_CONTROL_PRIMARY_BUTTON_CLASS } from '@/features/canvas/ui/nodeControlStyles';
import { NodeInlineError } from '@/features/canvas/ui/NodeInlineError';
import { resolveNodeSurfaceStateClass } from '@/features/canvas/ui/nodeSurfaceStyles';
import { useCanvasStore } from '@/stores/canvasStore';

type Model3DSplitNodeProps = NodeProps & { id: string; data: Model3dSplitNodeData; selected?: boolean };

/** Single-row 3D component split node: title, split model, action. No preview of its own. */
export const Model3DSplitNode = memo(({ id, data, selected }: Model3DSplitNodeProps) => {
  const { t } = useTranslation();
  const setSelectedNode = useCanvasStore((s) => s.setSelectedNode);
  const updateNodeData = useCanvasStore((s) => s.updateNodeData);
  const updateNodeDataWithoutHistory = useCanvasStore((s) => s.updateNodeDataWithoutHistory);
  const managedModels = useManagedCatalogStore((s) => s.models);
  const nodes = useCanvasStore((s) => s.nodes);
  const edges = useCanvasStore((s) => s.edges);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const splitModels = useMemo(() => listManagedModel3dSplitModels(managedModels), [managedModels]);
  const selectedModel = useMemo(() => resolveManagedModel3dSplitModel(managedModels, data.model), [data.model, managedModels]);
  const sourceState = useMemo(() => resolveModel3dSplitSourceState(id, nodes, edges), [edges, id, nodes]);

  useEffect(() => {
    if (selectedModel && data.model !== selectedModel.id) {
      updateNodeDataWithoutHistory(id, { model: selectedModel.id });
    }
  }, [data.model, id, selectedModel, updateNodeDataWithoutHistory]);

  useEffect(() => { setSubmitError(null); }, [sourceState.sourceNodeId, sourceState.reason, data.model]);

  const dropdownOptions = useMemo(() => splitModels.map((m) => ({ value: m.id, label: m.displayName })), [splitModels]);
  const blockedReason = !selectedModel ? 'no-model' : sourceState.ready ? null : sourceState.reason;
  const isDisabled = isSubmitting || blockedReason !== null;
  const disabledHint = blockedReason ? t(MODEL3D_SPLIT_BLOCKED_I18N[blockedReason]) : null;

  const handleSplit = useCallback(async () => {
    if (isSubmitting) return;
    setIsSubmitting(true);
    setSubmitError(null);
    try {
      await runModel3dSplitNode(id, { t });
    } catch (error) {
      setSubmitError(formatModel3dSplitError(t, error));
    } finally {
      setIsSubmitting(false);
    }
  }, [id, isSubmitting, t]);

  const splitButton = (
    <UiButton
      type="button" variant="primary" disabled={isDisabled} aria-busy={isSubmitting}
      aria-disabled={isDisabled}
      className={`nodrag nowheel shrink-0 whitespace-nowrap ${NODE_CONTROL_PRIMARY_BUTTON_CLASS}`}
      onClick={(event) => { event.stopPropagation(); void handleSplit(); }}
    >
      {isSubmitting
        ? <Loader2 className={`${NODE_CONTROL_ICON_CLASS} animate-spin`} strokeWidth={2.8} />
        : <Blocks className={NODE_CONTROL_ICON_CLASS} />}
      {isSubmitting ? t('model3d.split.submitting') : t('model3d.split.action')}
    </UiButton>
  );

  return (
    <div
      onClick={() => setSelectedNode(id)}
      style={{ width: MODEL3D_SPLIT_NODE_WIDTH }}
      className={`group relative flex flex-col gap-1.5 overflow-visible rounded-[var(--node-radius)] border bg-surface-dark/90 p-2 transition-colors duration-150 ${resolveNodeSurfaceStateClass(selected)}`}
    >
      <Handle type="target" id="target" position={Position.Left} />
      <Handle type="source" id="source" position={Position.Right} />
      <div className="flex h-8 items-center gap-1.5 px-0.5">
        <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[11px] font-medium text-text-dark">
          <Blocks className="h-3.5 w-3.5 text-text-muted" />{t('model3d.split.title')}
        </span>
        {selectedModel ? (
          <div className="nodrag nowheel min-w-0 max-w-[120px]" onClick={(event) => event.stopPropagation()}>
            <UiSelect
              aria-label={t('model3d.split.selectModel')} value={selectedModel.id}
              className="nodrag nowheel !h-6 !rounded-[6px] !px-1.5 font-mono !text-[10px]"
              onChange={(event) => updateNodeData(id, { model: event.target.value })}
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
        {disabledHint ? (
          <UiTooltip content={disabledHint} delay={120}><span className="inline-flex">{splitButton}</span></UiTooltip>
        ) : splitButton}
      </div>
      {submitError && <NodeInlineError message={submitError} />}
    </div>
  );
});

Model3DSplitNode.displayName = 'Model3DSplitNode';
