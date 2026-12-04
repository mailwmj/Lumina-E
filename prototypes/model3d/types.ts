import frontBg from './assets/front-bg.png';
import frontCutout from './assets/front-cutout.png';
import backBg from './assets/back-bg.png';
import backCutout from './assets/back-cutout.png';
import leftBg from './assets/left-bg.png';
import leftCutout from './assets/left-cutout.png';
import rightCutout from './assets/right-cutout.png';
import resultTextured from './assets/result-textured.png';
import resultClay from './assets/result-clay.png';
import resultSplit from './assets/result-split.png';

export const ASSETS = {
  frontBg, frontCutout, backBg, backCutout, leftBg, leftCutout, rightCutout,
  resultTextured, resultClay, resultSplit,
} as const;

export type ScenarioId = 'A' | 'B' | 'C' | 'D' | 'E' | 'F';
export const SCENARIOS: { id: ScenarioId; label: string }[] = [
  { id: 'A', label: 'A 文生 3D' }, { id: 'B', label: 'B 单图（带背景）' },
  { id: 'C', label: 'C 多视图' }, { id: 'D', label: 'D 白模' },
  { id: 'E', label: 'E 校验与运行' }, { id: 'F', label: 'F 结果与拆分' },
];

export type ViewSlotKey = 'front' | 'back' | 'left' | 'right' | 'left_front' | 'right_front' | 'top' | 'bottom';
export const VIEW_SLOTS: { key: ViewSlotKey; label: string }[] = [
  { key: 'front', label: '正视' }, { key: 'back', label: '后视' }, { key: 'left', label: '左视' }, { key: 'right', label: '右视' },
  { key: 'left_front', label: '左前' }, { key: 'right_front', label: '右前' }, { key: 'top', label: '顶视' }, { key: 'bottom', label: '底视' },
];

export interface ViewSlotItem { sourceNodeId: string; label: string; src: string; cutoutSrc: string; transparent: boolean; }
export type ViewSlotsMap = Partial<Record<ViewSlotKey, ViewSlotItem>>;
export type StyleOption = '无' | '青花瓷' | '中国风' | '雕塑' | '卡通' | '赛博朋克';
export const STYLE_OPTIONS: StyleOption[] = ['无', '青花瓷', '中国风', '雕塑', '卡通', '赛博朋克'];
export type GenerateType = 'textured' | 'geometry';
export type TextureResolution = '2K' | '4K' | '8K';
export type TextureFormat = 'PNG' | 'JPG' | 'WEBP';
export type ModelFormat = 'GLB' | 'FBX' | 'OBJ' | 'STL' | 'USDZ';

export interface Model3DParams {
  generateType: GenerateType; faceCount: number; faceStrict: boolean; pbr: boolean;
  texRes: TextureResolution; seamless: boolean; keepLighting: boolean; aoStrength: number;
  texFormat: TextureFormat; modelFormat: ModelFormat;
}

export const DEFAULT_MODEL3D_PARAMS: Model3DParams = {
  generateType: 'textured', faceCount: 500000, faceStrict: false, pbr: true,
  texRes: '4K', seamless: true, keepLighting: false, aoStrength: 0.25, texFormat: 'PNG', modelFormat: 'GLB',
};

export interface DemoImageNodeData { id: string; title: string; src: string; cutoutSrc: string; transparent: boolean; dimmed?: boolean; }
export interface CanvasPickOption { id: string; label: string; src: string; cutoutSrc: string; transparent: boolean; }
export const CANVAS_PICK_OPTIONS: CanvasPickOption[] = [
  { id: 'img-front-cut', label: '正视 · 透明底', src: frontCutout, cutoutSrc: frontCutout, transparent: true },
  { id: 'img-back-bg', label: '后视 · 场景图', src: backBg, cutoutSrc: backCutout, transparent: false },
  { id: 'img-left-bg', label: '左视 · 场景图', src: leftBg, cutoutSrc: leftCutout, transparent: false },
  { id: 'img-right-cut', label: '右视 · 透明底', src: rightCutout, cutoutSrc: rightCutout, transparent: true },
];

export interface ModelPartItem { id: string; name: string; faces: number; fileName: string; box: { left: number; top: number; width: number; height: number }; }
export const SPLIT_PARTS: ModelPartItem[] = [
  { id: 'visor', name: '头盔面罩', faces: 18420, fileName: 'model-a7f2c1-part-1.glb', box: { left: 29, top: 20, width: 27, height: 17 } },
  { id: 'head', name: '头部主体', faces: 42600, fileName: 'model-a7f2c1-part-2.glb', box: { left: 32, top: 7, width: 39, height: 34 } },
  { id: 'torso', name: '胸甲与躯干', faces: 68400, fileName: 'model-a7f2c1-part-3.glb', box: { left: 33, top: 44, width: 35, height: 27 } },
  { id: 'left-arm', name: '左臂组件', faces: 24150, fileName: 'model-a7f2c1-part-4.glb', box: { left: 19, top: 49, width: 10, height: 22 } },
  { id: 'right-arm', name: '右臂组件', faces: 24150, fileName: 'model-a7f2c1-part-5.glb', box: { left: 70, top: 49, width: 10, height: 22 } },
  { id: 'base', name: '推进底座', faces: 32280, fileName: 'model-a7f2c1-part-6.glb', box: { left: 34, top: 72, width: 32, height: 17 } },
];

export const MODEL3D_OPTIONS = ['3D 标准版', '3D 精细版'] as const;
export const SPLIT_MODEL_OPTIONS = ['组件拆分 标准版', '组件拆分 精细版'] as const;
export const DOWNLOAD_PRESET_DIRS = [
  '~/Projects/Character-3D/exports',
  '/Volumes/StudioShare/Assets/Models',
] as const;

export function buildParamsSummary(p: Model3DParams): string {
  const parts = [p.generateType === 'textured' ? '几何纹理' : '白模', `${p.faceCount} 面`];
  if (p.generateType === 'textured') {
    if (p.pbr) parts.push('PBR');
    parts.push(p.texRes);
  }
  parts.push(p.modelFormat);
  return parts.join(' · ');
}
