import { useEffect, useState } from 'react';
import { UiButton, UiModal, UiTooltip } from '@/components/ui';
import { Moon, RotateCcw, Sun } from '@/components/ui/icons';
import {
  ASSETS, DEFAULT_MODEL3D_PARAMS, SCENARIOS,
  type CanvasPickOption, type DemoImageNodeData, type Model3DParams,
  type ScenarioId, type StyleOption, type ViewSlotItem, type ViewSlotKey, type ViewSlotsMap,
} from './types';
import { CubeGlyph, OPTION_ACTIVE_CLASS, OPTION_IDLE_CLASS, SEGMENTED_GROUP_CLASS } from './components/PrototypeControls';
import { Model3DGenNode } from './components/Model3DGenNode';
import { DemoImageNode, Model3DResultNode, Model3DSplitNode } from './components/Model3DResultAndSplitNodes';
import { Model3DViewerModal } from './components/Model3DViewerModal';

interface SceneState {
  views: ViewSlotsMap; prompt: string; style: StyleOption; params: Model3DParams;
  paramsCollapsed: boolean; modelName: string; outputCount: number;
  leftImages: DemoImageNodeData[]; mattedAdded: boolean;
}
type SplitStage = 'before' | 'splitting' | 'done' | 'expired';

const mkView = (id: string, label: string, src: string, cutoutSrc: string, transparent: boolean): ViewSlotItem =>
  ({ sourceNodeId: id, label, src, cutoutSrc, transparent });

function createInitialScene(scene: ScenarioId): SceneState {
  const base: SceneState = {
    views: {}, prompt: '', style: '无', params: { ...DEFAULT_MODEL3D_PARAMS },
    paramsCollapsed: false, modelName: '3D 标准版', outputCount: 1, leftImages: [], mattedAdded: false,
  };
  if (scene === 'A') return { ...base, prompt: '一只穿复古宇航服的瓷釉质感小机器人，圆润比例，适合桌面手办摆件，干净四肢结构。', style: '卡通' };
  if (scene === 'B') return {
    ...base,
    views: { front: mkView('b-front-orig', '正视', ASSETS.frontBg, ASSETS.frontCutout, false) },
    leftImages: [{ id: 'b-front-orig', title: '角色正视 · 原图.png', src: ASSETS.frontBg, cutoutSrc: ASSETS.frontCutout, transparent: false }],
  };
  if (scene === 'C') return {
    ...base,
    params: { ...DEFAULT_MODEL3D_PARAMS, faceCount: 1200000, aoStrength: 0.25 },
    views: {
      front: mkView('c-front', '正视', ASSETS.frontCutout, ASSETS.frontCutout, true),
      back: mkView('c-back', '后视', ASSETS.backBg, ASSETS.backCutout, false),
      left: mkView('c-left', '左视', ASSETS.leftBg, ASSETS.leftCutout, false),
      right: mkView('c-right', '右视', ASSETS.rightCutout, ASSETS.rightCutout, true),
    },
    leftImages: [
      { id: 'c-front', title: '正视 · 透明底.png', src: ASSETS.frontCutout, cutoutSrc: ASSETS.frontCutout, transparent: true },
      { id: 'c-back', title: '后视 · 场景图.png', src: ASSETS.backBg, cutoutSrc: ASSETS.backCutout, transparent: false },
      { id: 'c-left', title: '左视 · 场景图.png', src: ASSETS.leftBg, cutoutSrc: ASSETS.leftCutout, transparent: false },
      { id: 'c-right', title: '右视 · 透明底.png', src: ASSETS.rightCutout, cutoutSrc: ASSETS.rightCutout, transparent: true },
    ],
  };
  if (scene === 'D') return {
    ...base,
    params: { ...DEFAULT_MODEL3D_PARAMS, generateType: 'geometry', faceStrict: true },
    views: { front: mkView('d-front', '正视', ASSETS.frontCutout, ASSETS.frontCutout, true) },
    leftImages: [{ id: 'd-front', title: '角色正视 · 透明底.png', src: ASSETS.frontCutout, cutoutSrc: ASSETS.frontCutout, transparent: true }],
  };
  return {
    ...base, params: { ...DEFAULT_MODEL3D_PARAMS, faceCount: 800000 },
    views: {
      back: mkView('e-back', '后视', ASSETS.backCutout, ASSETS.backCutout, true),
      left: mkView('e-left', '左视', ASSETS.leftCutout, ASSETS.leftCutout, true),
      right: mkView('e-right', '右视', ASSETS.rightCutout, ASSETS.rightCutout, true),
    },
  };
}

function createSceneERunNode(): SceneState {
  return {
    views: {
      front: mkView('er-1', '正视', ASSETS.frontCutout, ASSETS.frontCutout, true),
      back: mkView('er-2', '后视', ASSETS.backCutout, ASSETS.backCutout, true),
      left: mkView('er-3', '左视', ASSETS.leftCutout, ASSETS.leftCutout, true),
      right: mkView('er-4', '右视', ASSETS.rightCutout, ASSETS.rightCutout, true),
    },
    prompt: '', style: '无',
    params: { ...DEFAULT_MODEL3D_PARAMS, faceCount: 1000000, aoStrength: 0.3 },
    paramsCollapsed: false, modelName: '3D 标准版', outputCount: 2, leftImages: [], mattedAdded: false,
  };
}

const bezier = (x1: number, y1: number, x2: number, y2: number) => {
  const dx = Math.max(48, Math.abs(x2 - x1) * 0.5);
  return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
};

function parseInit() {
  const sp = new URLSearchParams(window.location.search);
  const s = sp.get('scene')?.toUpperCase() as ScenarioId | undefined;
  const rawSplit = sp.get('split');
  const splitStage: SplitStage =
    rawSplit === 'before' || rawSplit === 'splitting' || rawSplit === 'expired' ? rawSplit : 'done';
  return { scene: (s && SCENARIOS.some((x) => x.id === s) ? s : 'C') as ScenarioId, dark: sp.get('theme') !== 'light', splitStage };
}

export function App() {
  const init = parseInit();
  const [scene, setScene] = useState<ScenarioId>(init.scene);
  const [isDark, setIsDark] = useState(init.dark);
  const [state, setState] = useState<SceneState>(() => createInitialScene(init.scene));
  const [eRunState, setERunState] = useState<SceneState>(createSceneERunNode);
  const [eSubmitting, setESubmitting] = useState(false);
  const [eFailedRetried, setEFailedRetried] = useState(false);
  const [mainSubmitting, setMainSubmitting] = useState(false);
  const [mainPendingCount, setMainPendingCount] = useState(0);
  const [locatedId, setLocatedId] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [fSel, setFSel] = useState<'result' | 'split' | 'splitResult'>(() => (init.splitStage === 'expired' ? 'split' : 'result'));
  const [splitStage, setSplitStage] = useState<SplitStage>(init.splitStage);
  const [splitModel, setSplitModel] = useState('组件拆分 标准版');
  const [splitSubmitting, setSplitSubmitting] = useState(false);
  const [chatAdded, setChatAdded] = useState<Record<string, boolean>>({});
  const [viewer, setViewer] = useState({ open: false, title: 'model-a7f2c1.glb', previewSrc: ASSETS.resultTextured, isSplit: false });
  const [bgConfirmOpen, setBgConfirmOpen] = useState(false);
  const [bgConfirmed, setBgConfirmed] = useState(false);

  useEffect(() => { document.documentElement.classList.toggle('dark', isDark); }, [isDark]);

  const showToast = (msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast((p) => (p === msg ? null : p)), 2400);
  };
  const switchScene = (next: ScenarioId) => {
    setScene(next); setState(createInitialScene(next)); setERunState(createSceneERunNode());
    setEFailedRetried(false); setMainPendingCount(0); setMainSubmitting(false); setESubmitting(false);
    setLocatedId(null); setFSel('result'); setSplitStage('done');
    setViewer((p) => ({ ...p, open: false })); setBgConfirmOpen(false); setBgConfirmed(false);
  };
  const handleLocate = (id: string) => {
    setLocatedId(id);
    window.setTimeout(() => setLocatedId((p) => (p === id ? null : p)), 1500);
  };

  const removeSlotBg = (slot: ViewSlotKey) => {
    setState((prev) => {
      const target = prev.views[slot];
      if (!target || target.transparent) return prev;
      if (scene === 'B' && slot === 'front') {
        const cutoutId = 'b-front-cutout';
        return {
          ...prev, mattedAdded: true,
          leftImages: [
            { ...prev.leftImages[0], dimmed: true },
            { id: cutoutId, title: '去背景结果 · 正视.png', src: ASSETS.frontCutout, cutoutSrc: ASSETS.frontCutout, transparent: true },
          ],
          views: { ...prev.views, front: { ...target, sourceNodeId: cutoutId, src: target.cutoutSrc, transparent: true } },
        };
      }
      return {
        ...prev,
        leftImages: prev.leftImages.map((img) =>
          img.id === target.sourceNodeId ? { ...img, title: img.title.replace(/场景图|原图/, '去背景结果'), src: img.cutoutSrc, transparent: true } : img,
        ),
        views: { ...prev.views, [slot]: { ...target, src: target.cutoutSrc, transparent: true } },
      };
    });
    showToast('已生成去背景结果节点并自动改接连线');
  };

  const removeAllBg = () => {
    if (scene === 'B') return removeSlotBg('front');
    setState((prev) => {
      const nextViews = { ...prev.views };
      const updated = new Set<string>();
      (Object.keys(nextViews) as ViewSlotKey[]).forEach((k) => {
        const v = nextViews[k];
        if (v && !v.transparent) { updated.add(v.sourceNodeId); nextViews[k] = { ...v, src: v.cutoutSrc, transparent: true }; }
      });
      return {
        ...prev, views: nextViews,
        leftImages: prev.leftImages.map((img) =>
          updated.has(img.id) ? { ...img, title: img.title.replace(/场景图|原图/, '去背景结果'), src: img.cutoutSrc, transparent: true } : img,
        ),
      };
    });
    showToast('已批量去除所有未透明视角的背景');
  };

  const makeGenHandlers = (setter: React.Dispatch<React.SetStateAction<SceneState>>, isMain: boolean) => ({
    onPromptChange: (prompt: string) => setter((p) => ({ ...p, prompt })),
    onStyleChange: (style: StyleOption) => setter((p) => ({ ...p, style })),
    onParamsChange: (patch: Partial<Model3DParams>) => setter((p) => ({ ...p, params: { ...p.params, ...patch } })),
    onToggleParamsCollapse: () => setter((p) => ({ ...p, paramsCollapsed: !p.paramsCollapsed })),
    onModelChange: (modelName: string) => setter((p) => ({ ...p, modelName })),
    onCountChange: (outputCount: number) => setter((p) => ({ ...p, outputCount })),
    onRemoveAllBackgrounds: isMain ? removeAllBg : () => undefined,
    onRemoveSlotBackground: isMain ? removeSlotBg : () => undefined,
    onLocateSource: handleLocate,
    onRemoveSlot: (slot: ViewSlotKey) => setter((p) => { const next = { ...p.views }; delete next[slot]; return { ...p, views: next }; }),
    onSwapSlots: (a: ViewSlotKey, b: ViewSlotKey) => setter((p) => {
      const next = { ...p.views }; const va = next[a]; const vb = next[b];
      va ? (next[b] = va) : delete next[b]; vb ? (next[a] = vb) : delete next[a];
      return { ...p, views: next };
    }),
    onPickFromCanvas: (slot: ViewSlotKey, opt: CanvasPickOption) =>
      setter((p) => ({ ...p, views: { ...p.views, [slot]: mkView(opt.id, opt.label, opt.src, opt.cutoutSrc, opt.transparent) } })),
    onLocalUpload: (slot: ViewSlotKey) => {
      setter((p) => ({ ...p, views: { ...p.views, [slot]: mkView(`up-${slot}`, '本地上传', ASSETS.frontCutout, ASSETS.frontCutout, true) } }));
      showToast('已从本地上传并自动连线到视图槽');
    },
  });

  const leftNodes: { node: DemoImageNodeData; left: number; top: number; size: number }[] = [];
  if (scene === 'B') {
    if (!state.mattedAdded && state.leftImages[0]) leftNodes.push({ node: state.leftImages[0], left: 72, top: 360, size: 176 });
    else state.leftImages.forEach((n, i) => leftNodes.push({ node: n, left: 72, top: i === 0 ? 225 : 485, size: 164 }));
  } else if (scene === 'C') {
    state.leftImages.forEach((n, i) => leftNodes.push({ node: n, left: 76, top: [144, 288, 432, 576][i], size: 112 }));
  } else if (scene === 'D' && state.leftImages[0]) {
    leftNodes.push({ node: state.leftImages[0], left: 88, top: 360, size: 168 });
  }

  const genLeft = scene === 'A' ? 190 : scene === 'C' ? 340 : 348;
  const resLeft = scene === 'A' ? 840 : scene === 'C' ? 976 : 980;
  const stageHeight = scene === 'E' ? 800 : 720;

  const edges: { id: string; d: string; active?: boolean; processing?: boolean; subtle?: boolean }[] = [];
  if (scene === 'A' || scene === 'B' || scene === 'C' || scene === 'D') {
    const connected = new Set(Object.values(state.views).filter(Boolean).map((v) => v!.sourceNodeId));
    if (scene === 'B' && state.mattedAdded) edges.push({ id: 'b-chain', d: 'M 206 307 L 206 403', subtle: true });
    leftNodes.forEach(({ node, left, top, size }) => {
      if (connected.has(node.id)) edges.push({ id: `in-${node.id}`, d: bezier(left + size, top, genLeft, 360), active: true });
    });
    if (mainPendingCount > 1) {
      const ys = mainPendingCount === 2 ? [252, 468] : [164, 360, 556];
      ys.forEach((y, i) => edges.push({ id: `gen-res-${i}`, d: bezier(genLeft + 560, 360, resLeft, y), processing: true }));
    } else {
      edges.push({ id: 'gen-res', d: bezier(genLeft + 560, 360, resLeft, 360), active: true, processing: mainPendingCount === 1 });
    }
  } else if (scene === 'E') {
    edges.push({ id: 'e-gen-1', d: bezier(596, 586, 696, 472), processing: true });
    edges.push({ id: 'e-gen-2', d: bezier(596, 586, 696, 700), processing: true });
    edges.push({ id: 'e-gen-fail', d: 'M 596 586 L 976 586', active: true, processing: eFailedRetried });
  } else if (scene === 'F') {
    edges.push({ id: 'f-1', d: bezier(412, 360, 500, 360), active: fSel === 'result' || fSel === 'split' });
    if (splitStage === 'splitting' || splitStage === 'done') {
      edges.push({ id: 'f-2', d: bezier(780, 360, 868, 360), active: fSel === 'split' || fSel === 'splitResult', processing: splitStage === 'splitting' });
    }
  }

  const isClay = state.params.generateType === 'geometry';
  const opaqueCount = Object.values(state.views).filter((v) => v && !v.transparent).length;
  const triggerGenerate = () => {
    setMainSubmitting(true);
    window.setTimeout(() => {
      setMainSubmitting(false);
      setMainPendingCount(state.outputCount);
      showToast(`已提交 ${state.outputCount} 个 3D 任务，右侧已创建占位结果节点`);
    }, 360);
  };
  const handleGenerateClick = () => {
    if (opaqueCount > 0 && !bgConfirmed) setBgConfirmOpen(true);
    else triggerGenerate();
  };

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-[var(--bg)] text-[var(--text)]">
      <header className="z-40 flex h-10 shrink-0 items-center justify-between gap-3 border-b border-[var(--ui-border-soft)] bg-[var(--ui-surface-panel)] px-3">
        <div className="flex items-center gap-2">
          <CubeGlyph className="h-4 w-4 text-text-muted" />
          <span className="text-xs font-medium text-text-dark">3D 节点界面原型</span>
        </div>

        <nav aria-label="场景切换" className={SEGMENTED_GROUP_CLASS}>
          {SCENARIOS.map((item) => (
            <button
              key={item.id} type="button" data-scene={item.id} aria-current={item.id === scene ? 'page' : undefined}
              onClick={() => switchScene(item.id)}
              className={`h-6 whitespace-nowrap rounded-[7px] px-2.5 text-[11px] font-medium transition-colors ${item.id === scene ? OPTION_ACTIVE_CLASS : OPTION_IDLE_CLASS}`}
            >
              {item.label}
            </button>
          ))}
        </nav>

        <div className="flex items-center gap-1.5">
          <UiTooltip content="重置当前场景" delay={180}>
            <button type="button" aria-label="重置当前场景" onClick={() => switchScene(scene)} className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-[var(--ui-border-soft)] bg-[var(--ui-surface-field)] text-text-muted transition-colors hover:bg-[var(--ui-hover)] hover:text-text-dark">
              <RotateCcw className="h-3.5 w-3.5" />
            </button>
          </UiTooltip>
          <UiTooltip content={isDark ? '切换到亮色主题' : '切换到暗色主题'} delay={180}>
            <button type="button" data-theme-toggle aria-label={isDark ? '切换到亮色主题' : '切换到暗色主题'} onClick={() => setIsDark((p) => !p)} className="inline-flex h-7 items-center gap-1.5 rounded-md border border-[var(--ui-border-soft)] bg-[var(--ui-surface-field)] px-2 text-[11px] font-medium text-text-dark transition-colors hover:bg-[var(--ui-hover)]">
              {isDark ? <Sun className="h-3.5 w-3.5 text-text-muted" /> : <Moon className="h-3.5 w-3.5 text-text-muted" />}
              <span>{isDark ? '暗色' : '亮色'}</span>
            </button>
          </UiTooltip>
        </div>
      </header>

      <main className="canvas-surface relative flex flex-1 items-center justify-center overflow-auto">
        <div aria-hidden="true" className="canvas-grid-background" style={{ '--canvas-grid-size': '28px', '--canvas-grid-x': '0px', '--canvas-grid-y': '0px' } as React.CSSProperties} />

        <div className="relative z-10 w-[1280px] shrink-0" style={{ height: stageHeight }}>
          <svg aria-hidden="true" width={1280} height={stageHeight} viewBox={`0 0 1280 ${stageHeight}`} className="pointer-events-none absolute inset-0 overflow-visible">
            {edges.map((e) => (
              <path
                key={e.id} d={e.d} fill="none" strokeLinecap="round"
                className={e.processing ? 'canvas-processing-edge__flow' : undefined}
                stroke={e.subtle ? 'rgb(var(--edge-rgb) / 0.45)' : e.processing ? 'rgb(var(--edge-rgb) / 0.96)' : e.active ? 'rgb(var(--edge-rgb) / 0.92)' : 'rgb(var(--edge-rgb) / 0.65)'}
                strokeWidth={e.processing ? 2.2 : e.active ? 2.1 : 1.8}
                strokeDasharray={e.subtle ? '4 5' : e.processing ? '8 10' : '6 5'}
              />
            ))}
          </svg>

          {(scene === 'A' || scene === 'B' || scene === 'C' || scene === 'D') && (
            <>
              {leftNodes.map(({ node, left, top, size }) => (
                <div key={node.id} className="absolute" style={{ left, top, transform: 'translateY(-50%)' }}>
                  <DemoImageNode node={node} size={size} highlighted={locatedId === node.id} />
                </div>
              ))}
              <div className="absolute" style={{ left: genLeft, top: 360, transform: 'translateY(-50%)' }}>
                <Model3DGenNode selected {...state} isSubmitting={mainSubmitting} {...makeGenHandlers(setState, true)} onGenerate={handleGenerateClick} />
              </div>
              {mainPendingCount > 0 ? (
                (mainPendingCount === 1 ? [360] : mainPendingCount === 2 ? [252, 468] : [164, 360, 556]).map((y, idx) => (
                  <div key={idx} className="absolute" style={{ left: resLeft, top: y, transform: 'translateY(-50%)' }}>
                    <Model3DResultNode
                      title={`3D 模型结果 #${idx + 1}`} status="generating"
                      progress={idx === 0 ? 0.62 : idx === 1 ? 0.34 : 0.18}
                      width={mainPendingCount === 1 ? 264 : 216} height={mainPendingCount === 1 ? 264 : 186}
                      showRightHandle={false}
                    />
                  </div>
                ))
              ) : (
                <div className="absolute" style={{ left: resLeft, top: 360, transform: 'translateY(-50%)' }}>
                  <Model3DResultNode
                    title="3D 模型结果" previewSrc={isClay ? ASSETS.resultClay : ASSETS.resultTextured}
                    metadataText={`${isClay ? 'model-b3e910' : 'model-a7f2c1'}.${state.params.modelFormat.toLowerCase()} · ${isClay ? '白模 · ' : ''}${state.params.faceCount} 面`}
                    formats={state.params.modelFormat === 'GLB' ? ['GLB', 'OBJ'] : ['GLB', state.params.modelFormat]}
                    defaultFormat={state.params.modelFormat} showRightHandle={false}
                    onView={() => setViewer({ open: true, title: isClay ? 'model-b3e910.glb' : 'model-a7f2c1.glb', previewSrc: isClay ? ASSETS.resultClay : ASSETS.resultTextured, isSplit: false })}
                    onDownloadNotice={showToast}
                  />
                </div>
              )}
            </>
          )}

          {scene === 'E' && (
            <>
              <div className="absolute" style={{ left: 36, top: 184, transform: 'translateY(-50%)' }}>
                <Model3DGenNode selected {...state} {...makeGenHandlers(setState, true)} />
              </div>
              <div className="absolute" style={{ left: 36, top: 586, transform: 'translateY(-50%)' }}>
                <Model3DGenNode
                  {...eRunState} isSubmitting={eSubmitting} {...makeGenHandlers(setERunState, false)}
                  onGenerate={() => {
                    setESubmitting(true);
                    window.setTimeout(() => { setESubmitting(false); showToast('已提交 2 个 3D 任务，节点保持可编辑'); }, 360);
                  }}
                />
              </div>
              <div className="absolute" style={{ left: 696, top: 472, transform: 'translateY(-50%)' }}>
                <Model3DResultNode title="3D 结果 #1" status="generating" progress={0.68} width={236} height={198} showRightHandle={false} />
              </div>
              <div className="absolute" style={{ left: 696, top: 700, transform: 'translateY(-50%)' }}>
                <Model3DResultNode title="3D 结果 #2" status="generating" progress={0.32} width={236} height={198} showRightHandle={false} />
              </div>
              <div className="absolute" style={{ left: 976, top: 586, transform: 'translateY(-50%)' }}>
                <Model3DResultNode
                  title="3D 结果 #3" status={eFailedRetried ? 'generating' : 'failed'} progress={0.24}
                  width={260} height={222} showRightHandle={false}
                  errorMessage="当前队列繁忙导致任务超时，请稍后重试（错误码：generation_timeout）。"
                  onRetry={() => { setEFailedRetried(true); showToast('已重新提交失败的 3D 任务'); }}
                  onErrorDetails={() => showToast('错误码：generation_timeout（已复制到报告）')}
                />
              </div>
            </>
          )}

          {scene === 'F' && (
            <>
              <div className="absolute left-1/2 top-6 z-20 -translate-x-1/2">
                <div role="radiogroup" aria-label="拆分状态切换" className={SEGMENTED_GROUP_CLASS}>
                  {([
                    { id: 'before', label: '拆分前' },
                    { id: 'splitting', label: '拆分中' },
                    { id: 'done', label: '拆分完成' },
                    { id: 'expired', label: '源已过期' },
                  ] as { id: SplitStage; label: string }[]).map((st) => (
                    <button
                      key={st.id} type="button" role="radio" aria-checked={splitStage === st.id} data-split-stage={st.id}
                      onClick={() => {
                        setSplitStage(st.id);
                        setFSel(st.id === 'expired' ? 'split' : 'result');
                      }}
                      className={`h-6 rounded-[7px] px-3 text-[11px] font-medium transition-colors ${splitStage === st.id ? OPTION_ACTIVE_CLASS : OPTION_IDLE_CLASS}`}
                    >
                      {st.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="absolute" style={{ left: 148, top: 360, transform: 'translateY(-50%)' }}>
                <Model3DResultNode
                  nodeTestId="f-result" title="3D 结果" previewSrc={ASSETS.resultTextured} selected={fSel === 'result'}
                  metadataText="model-a7f2c1.fbx · 500000 面" formats={['GLB', 'FBX']} defaultFormat="FBX" addedToChat={Boolean(chatAdded.result)}
                  onSelect={() => setFSel('result')}
                  onView={() => setViewer({ open: true, title: 'model-a7f2c1.fbx', previewSrc: ASSETS.resultTextured, isSplit: false })}
                  onSplit={() => { setFSel('split'); showToast('已定位到下游「3D 组件拆分」节点'); }}
                  onToggleChat={() => setChatAdded((p) => ({ ...p, result: true }))} onDownloadNotice={showToast}
                />
              </div>
              <div className="absolute" style={{ left: 500, top: 360, transform: 'translateY(-50%)' }}>
                <Model3DSplitNode
                  selected={fSel === 'split'} modelName={splitModel} isSubmitting={splitSubmitting}
                  sourceExpired={splitStage === 'expired'}
                  onSelect={() => setFSel('split')} onModelChange={setSplitModel}
                  onRunSplit={() => {
                    setSplitSubmitting(true);
                    window.setTimeout(() => { setSplitSubmitting(false); setSplitStage('splitting'); showToast('已提交组件拆分任务，右侧已创建占位结果节点'); }, 360);
                  }}
                />
              </div>
              {splitStage === 'splitting' && (
                <div className="absolute" style={{ left: 868, top: 360, transform: 'translateY(-50%)' }}>
                  <Model3DResultNode title="拆分结果（生成中）" status="generating" progress={0.58} waitingLabel="正在拆分组件…" isSplitPlaceholder showRightHandle={false} />
                </div>
              )}
              {splitStage === 'done' && (
                <div className="absolute" style={{ left: 868, top: 360, transform: 'translateY(-50%)' }}>
                  <Model3DResultNode
                    nodeTestId="f-split-result" title="拆分结果" previewSrc={ASSETS.resultSplit} selected={fSel === 'splitResult'} partCount={6}
                    metadataText="model-a7f2c1-parts.zip · 6 个部件" addedToChat={Boolean(chatAdded.splitResult)} showRightHandle={false}
                    onSelect={() => setFSel('splitResult')}
                    onView={() => setViewer({ open: true, title: 'model-a7f2c1-parts.zip', previewSrc: ASSETS.resultSplit, isSplit: true })}
                    onToggleChat={() => setChatAdded((p) => ({ ...p, splitResult: true }))} onDownloadNotice={showToast}
                  />
                </div>
              )}
            </>
          )}
        </div>

        {toast && (
          <div className="pointer-events-none fixed bottom-5 left-1/2 z-50 -translate-x-1/2 rounded-full border border-[var(--ui-border-strong)] bg-[var(--ui-surface-elevated)] px-3.5 py-1.5 text-xs text-text-dark shadow-[var(--ui-shadow-toolbar)]">
            {toast}
          </div>
        )}
      </main>

      <Model3DViewerModal
        open={viewer.open} title={viewer.title} previewSrc={viewer.previewSrc} isSplit={viewer.isSplit}
        formats={['GLB', 'FBX']} defaultFormat="FBX"
        onClose={() => setViewer((p) => ({ ...p, open: false }))}
        onDownloadNotice={showToast}
      />

      <UiModal
        isOpen={bgConfirmOpen} title="参考图包含背景" widthClassName="w-[400px]" closeLabel="关闭"
        onClose={() => setBgConfirmOpen(false)}
        footer={
          <>
            <UiButton type="button" variant="muted" size="sm" onClick={() => { setBgConfirmed(true); setBgConfirmOpen(false); triggerGenerate(); }}>仍然生成</UiButton>
            <UiButton type="button" variant="primary" size="sm" onClick={() => { setBgConfirmOpen(false); removeAllBg(); }}>先去除背景</UiButton>
          </>
        }
      >
        <p className="text-xs leading-5 text-text-muted">
          当前有 <span className="font-mono font-medium text-text-dark">{opaqueCount}</span> 张视角图未去除背景，背景会被生成为 3D 模型的一部分。建议先去除背景再生成。
        </p>
      </UiModal>
    </div>
  );
}
