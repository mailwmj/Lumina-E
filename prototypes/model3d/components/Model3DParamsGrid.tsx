import { useEffect, useState } from 'react';
import { UiSelect } from '@/components/ui';
import { ChevronDown, ChevronRight } from '@/components/ui/icons';
import { buildParamsSummary, type GenerateType, type Model3DParams, type ModelFormat, type TextureFormat, type TextureResolution } from '../types';
import { InfoHint, OPTION_ACTIVE_CLASS, OPTION_IDLE_CLASS, SEGMENTED_GROUP_CLASS, UiSlider, UiSwitch } from './PrototypeControls';

const FACE_MIN = 1000;
const FACE_MAX = 2000000;
const TEX_RES_OPTIONS: TextureResolution[] = ['2K', '4K', '8K'];
const TEX_FORMAT_OPTIONS: TextureFormat[] = ['PNG', 'JPG', 'WEBP'];
const MODEL_FORMAT_OPTIONS: ModelFormat[] = ['GLB', 'FBX', 'OBJ', 'STL', 'USDZ'];
const MONO_INPUT =
  'h-6 shrink-0 rounded-[6px] border border-[var(--ui-border-soft)] bg-[var(--ui-surface-field)] px-1.5 text-right font-mono text-[11px] tabular-nums text-text-dark outline-none transition-colors focus:border-accent/60 disabled:opacity-50';

function SwitchCell({ label, hint, checked, disabled, onChange }: {
  label: string; hint?: string; checked: boolean; disabled: boolean; onChange: (v: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="inline-flex items-center gap-1 text-[11px] text-text-muted">
        <span>{label}</span>
        {hint && <InfoHint content={hint} />}
      </span>
      <UiSwitch ariaLabel={label} checked={checked} disabled={disabled} onCheckedChange={onChange} />
    </div>
  );
}

export function Model3DParamsGrid({ params, isMultiview, collapsed, disabled = false, onToggleCollapse, onChange }: {
  params: Model3DParams; isMultiview: boolean; collapsed: boolean; disabled?: boolean;
  onToggleCollapse: () => void; onChange: (patch: Partial<Model3DParams>) => void;
}) {
  const [faceDraft, setFaceDraft] = useState(String(params.faceCount));
  const [aoDraft, setAoDraft] = useState(params.aoStrength.toFixed(2));
  useEffect(() => setFaceDraft(String(params.faceCount)), [params.faceCount]);
  useEffect(() => setAoDraft(params.aoStrength.toFixed(2)), [params.aoStrength]);

  const commitFace = () => {
    const n = Math.round(Number(faceDraft));
    const v = Number.isFinite(n) ? Math.min(FACE_MAX, Math.max(FACE_MIN, n)) : params.faceCount;
    onChange({ faceCount: v });
    setFaceDraft(String(v));
  };
  const commitAo = () => {
    const n = Number(aoDraft);
    const v = Number.isFinite(n) ? Math.round(Math.min(1, Math.max(0, n)) * 100) / 100 : params.aoStrength;
    onChange({ aoStrength: v });
    setAoDraft(v.toFixed(2));
  };

  const isTextured = params.generateType === 'textured';

  return (
    <section className="min-w-0 shrink-0">
      <button
        type="button" aria-expanded={!collapsed} onClick={(e) => { e.stopPropagation(); onToggleCollapse(); }}
        className="mb-1 flex w-full items-center justify-between gap-2 text-left text-[10px] font-medium text-text-muted transition-colors hover:text-text-dark"
      >
        <span className="inline-flex shrink-0 items-center gap-1">
          {collapsed ? <ChevronRight className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
          <span>参数</span>
        </span>
        {collapsed && <span data-params-summary className="min-w-0 truncate font-mono text-[10px] text-text-muted">{buildParamsSummary(params)}</span>}
      </button>

      {!collapsed && (
        <div className="grid grid-cols-2 items-center gap-x-5 gap-y-2 rounded-lg border border-[var(--ui-border-soft)] bg-[var(--ui-surface-field)] px-2.5 py-2">
          <div className="col-span-2 flex items-center justify-between gap-3">
            <span className="text-[11px] text-text-muted">任务类型</span>
            <div role="radiogroup" aria-label="任务类型" className={SEGMENTED_GROUP_CLASS}>
              {([{ value: 'textured', label: '几何纹理' }, { value: 'geometry', label: '白模' }] as { value: GenerateType; label: string }[]).map((opt) => (
                <button
                  key={opt.value} type="button" role="radio" aria-checked={params.generateType === opt.value} disabled={disabled}
                  onClick={(e) => { e.stopPropagation(); onChange({ generateType: opt.value }); }}
                  className={`h-6 rounded-[7px] px-3 text-[11px] font-medium transition-colors ${params.generateType === opt.value ? OPTION_ACTIVE_CLASS : OPTION_IDLE_CLASS}`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex min-w-0 items-center gap-2">
            <span className="shrink-0 text-[11px] text-text-muted">目标面数</span>
            <UiSlider ariaLabel="目标面数" min={FACE_MIN} max={FACE_MAX} step={1000} value={params.faceCount} disabled={disabled} onChange={(faceCount) => onChange({ faceCount })} />
            <input
              type="text" inputMode="numeric" aria-label="目标面数数值" disabled={disabled} value={faceDraft}
              onClick={(e) => e.stopPropagation()} onChange={(e) => setFaceDraft(e.target.value.replace(/[^\d]/g, ''))}
              onBlur={commitFace} onKeyDown={(e) => e.key === 'Enter' && commitFace()}
              className={`${MONO_INPUT} w-[74px]`}
            />
          </div>
          <SwitchCell label="严格面数" hint="严格贴近目标面数输出，关闭时模型会在允许范围内自动优化拓扑。" checked={params.faceStrict} disabled={disabled} onChange={(faceStrict) => onChange({ faceStrict })} />

          {isTextured && (
            <>
              <SwitchCell label="PBR 贴图" checked={params.pbr} disabled={disabled} onChange={(pbr) => onChange({ pbr })} />
              <div className="flex items-center justify-between gap-2">
                <span className="shrink-0 text-[11px] text-text-muted">纹理分辨率</span>
                <div role="radiogroup" aria-label="纹理分辨率" className={SEGMENTED_GROUP_CLASS}>
                  {TEX_RES_OPTIONS.map((res) => (
                    <button
                      key={res} type="button" role="radio" aria-checked={params.texRes === res} disabled={disabled}
                      onClick={(e) => { e.stopPropagation(); onChange({ texRes: res }); }}
                      className={`h-6 w-8 rounded-[7px] font-mono text-[11px] transition-colors ${params.texRes === res ? OPTION_ACTIVE_CLASS : OPTION_IDLE_CLASS}`}
                    >
                      {res}
                    </button>
                  ))}
                </div>
              </div>

              <SwitchCell label="减少接缝" hint="优化 UV 展开与接缝过渡，减少贴图拼接处的可见裂纹。" checked={params.seamless} disabled={disabled} onChange={(seamless) => onChange({ seamless })} />
              <SwitchCell label="保留原图光照" hint="将参考图中的光影烘焙进纹理贴图；关闭时输出更均匀的漫反射贴图。" checked={params.keepLighting} disabled={disabled} onChange={(keepLighting) => onChange({ keepLighting })} />

              {isMultiview && (
                <>
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-text-muted">
                      <span>环境光遮蔽</span>
                      <InfoHint content="控制缝隙与转角处的阴影深度（0.00–1.00），仅在多视图模式下生效。" />
                    </span>
                    <UiSlider ariaLabel="环境光遮蔽" min={0} max={1} step={0.01} value={params.aoStrength} disabled={disabled} onChange={(aoStrength) => onChange({ aoStrength })} />
                    <input
                      type="text" inputMode="decimal" aria-label="环境光遮蔽数值" disabled={disabled} value={aoDraft}
                      onClick={(e) => e.stopPropagation()} onChange={(e) => setAoDraft(e.target.value.replace(/[^\d.]/g, ''))}
                      onBlur={commitAo} onKeyDown={(e) => e.key === 'Enter' && commitAo()}
                      className={`${MONO_INPUT} w-[48px]`}
                    />
                  </div>
                  <div aria-hidden="true" />
                </>
              )}

              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] text-text-muted">贴图格式</span>
                <div className="w-[88px]" onClick={(e) => e.stopPropagation()}>
                  <UiSelect compact aria-label="贴图格式" disabled={disabled} value={params.texFormat} onChange={(e) => onChange({ texFormat: e.target.value as TextureFormat })} className="!h-6 !px-2 font-mono !text-[11px]">
                    {TEX_FORMAT_OPTIONS.map((fmt) => <option key={fmt} value={fmt}>{fmt}</option>)}
                  </UiSelect>
                </div>
              </div>
            </>
          )}

          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-text-muted">模型格式</span>
            <div className="w-[88px]" onClick={(e) => e.stopPropagation()}>
              <UiSelect compact aria-label="模型格式" disabled={disabled} value={params.modelFormat} onChange={(e) => onChange({ modelFormat: e.target.value as ModelFormat })} className="!h-6 !px-2 font-mono !text-[11px]">
                {MODEL_FORMAT_OPTIONS.map((fmt) => <option key={fmt} value={fmt}>{fmt}</option>)}
              </UiSelect>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
