import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Model3dExtraParam, PublicModel3dOptions } from '@/commands/managed';
import { UiSelect, UiSlider, UiSwitch } from '@/components/ui';
import { ChevronDown, ChevronRight } from '@/components/ui/icons';
import type { Model3dParams } from '@/features/canvas/domain/canvasNodes';
import {
  MODEL3D_OPTION_ACTIVE_CLASS, MODEL3D_OPTION_IDLE_CLASS, MODEL3D_SEGMENTED_GROUP_CLASS, Model3DInfoHint,
} from './Model3DControls';

const MONO_INPUT_CLASS =
  'nodrag nowheel h-6 shrink-0 rounded-[6px] border border-[var(--ui-border-soft)] bg-[var(--ui-surface-field)] px-1.5 text-right font-mono text-[11px] tabular-nums text-text-dark outline-none transition-colors focus:border-accent/60 disabled:opacity-50';

/** 50000 -> 50K, 1500000 -> 1.5M: catalog tiers are shown as compact labels. */
function formatModel3dFaceChoice(value: number): string {
  const tier = (scaled: number) => Number(scaled.toFixed(2)).toString();
  if (value >= 1_000_000) return `${tier(value / 1_000_000)}M`;
  if (value >= 1_000) return `${tier(value / 1_000)}K`;
  return String(value);
}

function SwitchCell({ label, hint, checked, disabled, onChange }: {
  label: string; hint?: string; checked: boolean; disabled: boolean; onChange: (value: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="inline-flex items-center gap-1 text-[11px] text-text-muted">
        <span>{label}</span>
        {hint && <Model3DInfoHint content={hint} />}
      </span>
      <UiSwitch ariaLabel={label} checked={checked} disabled={disabled} onCheckedChange={onChange} />
    </div>
  );
}

export interface Model3DParamsGridProps {
  params: Model3dParams;
  options: Partial<PublicModel3dOptions>;
  isMultiview: boolean;
  collapsed: boolean;
  disabled?: boolean;
  onToggleCollapse: () => void;
  onChange: (patch: Partial<Model3dParams>) => void;
}

export function Model3DParamsGrid({
  params, options, isMultiview, collapsed, disabled = false, onToggleCollapse, onChange,
}: Model3DParamsGridProps) {
  const { t } = useTranslation();
  const faceRange = options.face_count;
  const faceChoices = faceRange?.choices?.length ? faceRange.choices : null;
  const generateTypes = options.generate_types ?? [];
  const texResolutions = options.tex_resolutions ?? [];
  const texFormats = options.tex_formats ?? [];
  const allModelFormats = options.model_formats ?? [];
  // Geometry results have no OBJ output.
  const modelFormats = params.generateType === 'geometry'
    ? allModelFormats.filter((format) => format !== 'obj')
    : allModelFormats;
  // Every control is driven by catalog options: a model that declares no texture
  // generation must not render PBR/seamless/lighting switches at all.
  const supportsTextured = generateTypes.includes('textured');
  // A catalog may narrow the parameter set; unlisted switches are not rendered at all.
  const exposes = (name: Model3dExtraParam) => !options.extra_params || options.extra_params.includes(name);

  // Unset (null) face count follows the catalog default until the user edits it.
  const effectiveFaceCount = params.faceCount ?? faceRange?.default ?? 0;
  const faceTier = faceChoices && faceRange
    ? (faceChoices.includes(effectiveFaceCount) ? effectiveFaceCount : faceRange.default)
    : null;
  const faceTierLabel = faceTier !== null ? formatModel3dFaceChoice(faceTier) : null;
  const [faceDraft, setFaceDraft] = useState(String(effectiveFaceCount));
  const [aoDraft, setAoDraft] = useState(params.aoStrength.toFixed(2));
  useEffect(() => setFaceDraft(String(effectiveFaceCount)), [effectiveFaceCount]);
  useEffect(() => setAoDraft(params.aoStrength.toFixed(2)), [params.aoStrength]);

  // Last value handed to the canvas; Enter and blur both commit against it so an
  // unchanged blur never writes (the field may show an unset catalog default).
  const committedFaceCountRef = useRef<number | null>(params.faceCount ?? null);
  useEffect(() => {
    committedFaceCountRef.current = params.faceCount ?? faceRange?.default ?? null;
  }, [faceRange?.default, params.faceCount]);
  const commitFace = () => {
    if (!faceRange) return;
    const n = Math.round(Number(faceDraft));
    const v = Number.isFinite(n) ? Math.min(faceRange.max, Math.max(faceRange.min, n)) : effectiveFaceCount;
    if (v !== committedFaceCountRef.current) {
      committedFaceCountRef.current = v;
      onChange({ faceCount: v });
    }
    setFaceDraft(String(v));
  };
  const commitAo = () => {
    const n = Number(aoDraft);
    const v = Number.isFinite(n) ? Math.round(Math.min(1, Math.max(0, n)) * 100) / 100 : params.aoStrength;
    onChange({ aoStrength: v });
    setAoDraft(v.toFixed(2));
  };

  const isTextured = supportsTextured && params.generateType === 'textured';
  const summaryParts = [
    isTextured ? t('model3d.params.generateTypeTextured') : t('model3d.params.generateTypeGeometry'),
    ...(faceRange ? [faceTierLabel ?? t('model3d.params.faceCountUnit', { count: effectiveFaceCount })] : []),
    ...(isTextured && params.pbr ? [t('model3d.params.pbrShort')] : []),
    ...(isTextured && texResolutions.length > 0 ? [params.texResolution.toUpperCase()] : []),
    ...(isTextured && texFormats.length > 0 ? [params.texFormat.toUpperCase()] : []),
    ...(modelFormats.length > 0 ? [(modelFormats.includes(params.modelFormat) ? params.modelFormat : modelFormats[0]).toUpperCase()] : []),
  ];

  const hasControls = generateTypes.length > 0
    || Boolean(faceRange)
    || supportsTextured
    || modelFormats.length > 0;

  if (!hasControls) {
    return null;
  }

  return (
    <section className="min-w-0 shrink-0">
      <button
        type="button" aria-expanded={!collapsed}
        onClick={(e) => { e.stopPropagation(); onToggleCollapse(); }}
        className="nodrag nowheel mb-1 flex w-full items-center justify-between gap-2 text-left text-[10px] font-medium text-text-muted transition-colors hover:text-text-dark"
      >
        <span className="inline-flex shrink-0 items-center gap-1">
          {collapsed ? <ChevronRight className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
          <span>{t('model3d.params.title')}</span>
        </span>
        {collapsed && <span data-params-summary className="min-w-0 truncate font-mono text-[10px] text-text-muted">{summaryParts.join(' · ')}</span>}
      </button>

      {!collapsed && (
        <div className="grid grid-cols-2 items-center gap-x-5 gap-y-2 rounded-lg border border-[var(--ui-border-soft)] bg-[var(--ui-surface-field)] px-2.5 py-2">
          {generateTypes.length > 0 && (
            <div className="col-span-2 flex items-center justify-between gap-3">
              <span className="text-[11px] text-text-muted">{t('model3d.params.generateType')}</span>
              <div role="radiogroup" aria-label={t('model3d.params.generateType')} className={MODEL3D_SEGMENTED_GROUP_CLASS}>
                {generateTypes.map((opt) => (
                  <button
                    key={opt} type="button" role="radio" aria-checked={params.generateType === opt} disabled={disabled}
                    onClick={(e) => { e.stopPropagation(); onChange({ generateType: opt }); }}
                    className={`nodrag nowheel h-6 rounded-[7px] px-3 text-[11px] font-medium transition-colors ${params.generateType === opt ? MODEL3D_OPTION_ACTIVE_CLASS : MODEL3D_OPTION_IDLE_CLASS}`}
                  >
                    {opt === 'textured' ? t('model3d.params.generateTypeTextured') : t('model3d.params.generateTypeGeometry')}
                  </button>
                ))}
              </div>
            </div>
          )}

          {faceRange && (
            <>
              {faceChoices ? (
                <div className="col-span-2 flex items-center justify-between gap-3">
                  <span className="text-[11px] text-text-muted">{t('model3d.params.faceCount')}</span>
                  <div role="radiogroup" aria-label={t('model3d.params.faceCount')} className={MODEL3D_SEGMENTED_GROUP_CLASS}>
                    {faceChoices.map((choice) => (
                      <button
                        key={choice} type="button" role="radio" aria-checked={faceTier === choice} disabled={disabled}
                        onClick={(e) => { e.stopPropagation(); onChange({ faceCount: choice }); }}
                        className={`nodrag nowheel h-6 rounded-[7px] px-2 font-mono text-[11px] transition-colors ${faceTier === choice ? MODEL3D_OPTION_ACTIVE_CLASS : MODEL3D_OPTION_IDLE_CLASS}`}
                      >
                        {formatModel3dFaceChoice(choice)}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="flex min-w-0 items-center gap-2">
                  <span className="shrink-0 text-[11px] text-text-muted">{t('model3d.params.faceCount')}</span>
                  <UiSlider ariaLabel={t('model3d.params.faceCount')} min={faceRange.min} max={faceRange.max} step={1000} value={effectiveFaceCount} disabled={disabled} onChange={(faceCount) => onChange({ faceCount })} />
                  <input
                    type="text" inputMode="numeric" aria-label={t('model3d.params.faceCountInput')} disabled={disabled} value={faceDraft}
                    onClick={(e) => e.stopPropagation()} onChange={(e) => setFaceDraft(e.target.value.replace(/[^\d]/g, ''))}
                    onBlur={commitFace} onKeyDown={(e) => e.key === 'Enter' && commitFace()}
                    className={`${MONO_INPUT_CLASS} w-[74px]`}
                  />
                </div>
              )}
              {exposes('face_strict') && (
                <SwitchCell label={t('model3d.params.faceStrict')} hint={t('model3d.params.faceStrictHint')} checked={params.faceStrict} disabled={disabled} onChange={(faceStrict) => onChange({ faceStrict })} />
              )}
              {faceChoices && exposes('face_strict') && <div aria-hidden="true" />}
            </>
          )}

          {isTextured && (
            <>
              {exposes('pbr') && <SwitchCell label={t('model3d.params.pbr')} checked={params.pbr} disabled={disabled} onChange={(pbr) => onChange({ pbr })} />}
              {texResolutions.length > 0 ? (
                <div className="flex items-center justify-between gap-2">
                  <span className="shrink-0 text-[11px] text-text-muted">{t('model3d.params.texResolution')}</span>
                  <div role="radiogroup" aria-label={t('model3d.params.texResolution')} className={MODEL3D_SEGMENTED_GROUP_CLASS}>
                    {texResolutions.map((res) => (
                      <button
                        key={res} type="button" role="radio" aria-checked={params.texResolution === res} disabled={disabled}
                        onClick={(e) => { e.stopPropagation(); onChange({ texResolution: res }); }}
                        className={`nodrag nowheel h-6 w-8 rounded-[7px] font-mono text-[11px] transition-colors ${params.texResolution === res ? MODEL3D_OPTION_ACTIVE_CLASS : MODEL3D_OPTION_IDLE_CLASS}`}
                      >
                        {res.toUpperCase()}
                      </button>
                    ))}
                  </div>
                </div>
              ) : <div aria-hidden="true" />}

              {exposes('seamless') && <SwitchCell label={t('model3d.params.seamless')} hint={t('model3d.params.seamlessHint')} checked={params.seamless} disabled={disabled} onChange={(seamless) => onChange({ seamless })} />}
              {exposes('keep_lighting') && <SwitchCell label={t('model3d.params.keepLighting')} hint={t('model3d.params.keepLightingHint')} checked={params.keepLighting} disabled={disabled} onChange={(keepLighting) => onChange({ keepLighting })} />}

              {isMultiview && supportsTextured && exposes('ao_strength') && (
                <>
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-text-muted">
                      <span>{t('model3d.params.aoStrength')}</span>
                      <Model3DInfoHint content={t('model3d.params.aoStrengthHint')} />
                    </span>
                    <UiSlider ariaLabel={t('model3d.params.aoStrength')} min={0} max={1} step={0.01} value={params.aoStrength} disabled={disabled} onChange={(aoStrength) => onChange({ aoStrength })} />
                    <input
                      type="text" inputMode="decimal" aria-label={t('model3d.params.aoStrengthInput')} disabled={disabled} value={aoDraft}
                      onClick={(e) => e.stopPropagation()} onChange={(e) => setAoDraft(e.target.value.replace(/[^\d.]/g, ''))}
                      onBlur={commitAo} onKeyDown={(e) => e.key === 'Enter' && commitAo()}
                      className={`${MONO_INPUT_CLASS} w-[48px]`}
                    />
                  </div>
                  <div aria-hidden="true" />
                </>
              )}

              {texFormats.length > 0 && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-text-muted">{t('model3d.params.texFormat')}</span>
                  <div className="nodrag nowheel w-[88px]" onClick={(e) => e.stopPropagation()}>
                    <UiSelect compact aria-label={t('model3d.params.texFormat')} disabled={disabled} value={params.texFormat} onChange={(e) => onChange({ texFormat: e.target.value })} className="nodrag nowheel !h-6 !px-2 font-mono !text-[11px]">
                      {texFormats.map((fmt) => <option key={fmt} value={fmt}>{fmt.toUpperCase()}</option>)}
                    </UiSelect>
                  </div>
                </div>
              )}
            </>
          )}

          {modelFormats.length > 0 && (
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] text-text-muted">{t('model3d.params.modelFormat')}</span>
              <div className="nodrag nowheel w-[88px]" onClick={(e) => e.stopPropagation()}>
                <UiSelect compact aria-label={t('model3d.params.modelFormat')} disabled={disabled} value={params.modelFormat} onChange={(e) => onChange({ modelFormat: e.target.value })} className="nodrag nowheel !h-6 !px-2 font-mono !text-[11px]">
                  {modelFormats.map((fmt) => <option key={fmt} value={fmt}>{fmt.toUpperCase()}</option>)}
                </UiSelect>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
