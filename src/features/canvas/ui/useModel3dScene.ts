import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { resolveImageDisplayUrl } from '@/features/canvas/application/imageData';
import { logger } from '@/lib/logger';

export type Model3dSceneStatus = 'idle' | 'loading' | 'ready' | 'error';
export interface Model3dPartStats {
  index: number;
  triangles: number;
}
export type Model3dRenderMode = 'textured' | 'clay' | 'wireframe';

export interface Model3dScenePart {
  index: number;
  path: string;
}

export interface UseModel3dSceneOptions {
  containerRef: React.RefObject<HTMLDivElement | null>;
  enabled: boolean;
  modelUrl: string | null;
  /** Split results load one GLB per part instead of the merged model. */
  parts: readonly Model3dScenePart[] | null;
}

interface SceneRuntime {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  controls: OrbitControls;
  roots: THREE.Object3D[];
  partRoots: Map<number, THREE.Object3D>;
  clayMaterials: Map<string, THREE.MeshStandardMaterial>;
  savedPose: { position: THREE.Vector3; target: THREE.Vector3 } | null;
  frameId: number | null;
  resizeObserver: ResizeObserver | null;
  disposed: boolean;
}

const ACCENT_HIGHLIGHT = 0x9de500;
const CLAY_COLOR = 0xd8d8d8;

function disposeMaterial(material: THREE.Material): void {
  const maps = material as unknown as Record<string, unknown>;
  for (const key of ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap', 'aoMap', 'alphaMap']) {
    const texture = maps[key];
    if (texture instanceof THREE.Texture) {
      texture.dispose();
    }
  }
  material.dispose();
}

/** Releases every GPU resource the viewer created; safe to call more than once. */
export function disposeModel3dScene(runtime: SceneRuntime): void {
  if (runtime.disposed) return;
  runtime.disposed = true;
  if (runtime.frameId !== null) {
    cancelAnimationFrame(runtime.frameId);
    runtime.frameId = null;
  }
  runtime.resizeObserver?.disconnect();
  runtime.controls.dispose();
  for (const root of runtime.roots) {
    root.traverse((child) => {
      const mesh = child as THREE.Mesh;
      mesh.geometry?.dispose();
      const material = mesh.material;
      if (Array.isArray(material)) {
        material.forEach(disposeMaterial);
      } else if (material) {
        disposeMaterial(material);
      }
    });
  }
  for (const material of runtime.clayMaterials.values()) {
    material.dispose();
  }
  runtime.clayMaterials.clear();
  runtime.scene.clear();
  runtime.renderer.dispose();
  runtime.renderer.forceContextLoss();
  runtime.renderer.domElement.remove();
}

function frameCamera(
  camera: THREE.PerspectiveCamera,
  controls: OrbitControls,
  roots: readonly THREE.Object3D[]
): void {
  const box = new THREE.Box3();
  for (const root of roots) {
    box.expandByObject(root);
  }
  if (box.isEmpty()) return;
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const maxDimension = Math.max(size.x, size.y, size.z, 0.001);
  // 1.2 keeps the model filling most of the square stage without clipping.
  const distance = (maxDimension / (2 * Math.tan((camera.fov * Math.PI) / 360))) * 1.2;
  const direction = new THREE.Vector3(0.75, 0.55, 1).normalize();
  camera.position.copy(center).addScaledVector(direction, distance);
  camera.near = Math.max(distance / 100, 0.01);
  camera.far = distance * 100;
  camera.updateProjectionMatrix();
  controls.target.copy(center);
  controls.update();
  // Saved pose is what "reset view" restores.
  controls.saveState();
}

export function useModel3dScene({ containerRef, enabled, modelUrl, parts }: UseModel3dSceneOptions) {
  const runtimeRef = useRef<SceneRuntime | null>(null);
  const [status, setStatus] = useState<Model3dSceneStatus>('idle');
  const [selectedPart, setSelectedPart] = useState<number | null>(null);
  const [hiddenParts, setHiddenParts] = useState<ReadonlySet<number>>(() => new Set());
  const [renderMode, setRenderModeState] = useState<Model3dRenderMode>('textured');
  const [partStats, setPartStats] = useState<Model3dPartStats[]>([]);

  const sourceKey = useMemo(() => {
    if (parts && parts.length > 0) {
      return `parts:${parts.map((part) => `${part.index}:${part.path}`).join('|')}`;
    }
    return modelUrl ? `model:${modelUrl}` : '';
  }, [modelUrl, parts]);

  const partList = useMemo(
    () => (parts && parts.length > 0 ? parts.map((part) => ({ index: part.index, path: part.path })) : []),
    [parts]
  );

  useEffect(() => {
    if (!enabled || !sourceKey) {
      setStatus('idle');
      return;
    }
    const container = containerRef.current;
    if (!container) return;

    let disposed = false;
    setStatus('loading');
    setSelectedPart(null);
    setHiddenParts(new Set());
    setPartStats([]);

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.domElement.setAttribute('data-model3d-canvas', 'true');
    renderer.domElement.style.width = '100%';
    renderer.domElement.style.height = '100%';
    renderer.domElement.style.display = 'block';
    container.append(renderer.domElement);

    const scene = new THREE.Scene();
    scene.background = null;
    const camera = new THREE.PerspectiveCamera(45, 1, 0.05, 2000);
    scene.add(new THREE.AmbientLight(0xffffff, 2.2));
    const keyLight = new THREE.DirectionalLight(0xffffff, 2.4);
    keyLight.position.set(3, 5, 4);
    scene.add(keyLight);
    const fillLight = new THREE.DirectionalLight(0xffffff, 1.1);
    fillLight.position.set(-4, -2, -3);
    scene.add(fillLight);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.screenSpacePanning = true;
    controls.minDistance = 0.05;

    const runtime: SceneRuntime = {
      renderer, scene, camera, controls, roots: [], partRoots: new Map(),
      clayMaterials: new Map(), savedPose: null, frameId: null, resizeObserver: null, disposed: false,
    };
    runtimeRef.current = runtime;

    const resize = () => {
      const width = Math.max(container.clientWidth, 1);
      const height = Math.max(container.clientHeight, 1);
      renderer.setSize(width, height, false);
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
    };
    resize();
    const resizeObserver = new ResizeObserver(resize);
    resizeObserver.observe(container);
    runtime.resizeObserver = resizeObserver;

    const animate = () => {
      if (runtime.disposed) return;
      controls.update();
      renderer.render(scene, camera);
      runtime.frameId = requestAnimationFrame(animate);
    };
    runtime.frameId = requestAnimationFrame(animate);

    const loader = new GLTFLoader();
    const load = (path: string) => new Promise<THREE.Object3D>((resolve, reject) => {
      loader.load(
        resolveImageDisplayUrl(path),
        (gltf) => resolve(gltf.scene),
        undefined,
        (error) => reject(error instanceof Error ? error : new Error(String(error)))
      );
    });

    const loadAll = async () => {
      if (partList.length > 0) {
        const loaded = await Promise.all(partList.map((part) => load(part.path)));
        return loaded.map((root, index) => ({ root, partIndex: partList[index].index }));
      }
      const root = await load(modelUrl as string);
      return [{ root, partIndex: null as number | null }];
    };

    void loadAll().then((loaded) => {
      if (disposed || runtime.disposed) {
        for (const item of loaded) {
          item.root.traverse((child) => {
            const mesh = child as THREE.Mesh;
            mesh.geometry?.dispose();
            const material = mesh.material;
            if (Array.isArray(material)) material.forEach(disposeMaterial);
            else if (material) disposeMaterial(material);
          });
        }
        return;
      }
      const stats: Model3dPartStats[] = [];
      for (const item of loaded) {
        runtime.roots.push(item.root);
        scene.add(item.root);
        if (item.partIndex !== null) {
          runtime.partRoots.set(item.partIndex, item.root);
          let triangles = 0;
          item.root.traverse((child) => {
            const mesh = child as THREE.Mesh;
            const geometry = mesh.geometry as THREE.BufferGeometry | undefined;
            if (!geometry) return;
            triangles += geometry.index ? geometry.index.count / 3 : (geometry.attributes.position?.count ?? 0) / 3;
          });
          stats.push({ index: item.partIndex, triangles: Math.round(triangles) });
        }
      }
      frameCamera(camera, controls, runtime.roots);
      runtime.savedPose = {
        position: camera.position.clone(),
        target: controls.target.clone(),
      };
      setPartStats(stats);
      setStatus('ready');
    }).catch((error) => {
      if (disposed) return;
      logger.error('[Model3dViewer] failed to load model', error);
      setStatus('error');
    });

    return () => {
      disposed = true;
      disposeModel3dScene(runtime);
      runtimeRef.current = null;
    };
  }, [containerRef, enabled, modelUrl, partList, sourceKey]);

  const resetView = useCallback(() => {
    const runtime = runtimeRef.current;
    if (!runtime) return;
    const { controls, camera, savedPose } = runtime;
    const previousDamping = controls.enableDamping;
    controls.enableDamping = false;
    // Clears any residual orbit damping so the restored pose is exact.
    controls.update();
    controls.reset();
    if (savedPose) {
      controls.target.copy(savedPose.target);
      camera.position.copy(savedPose.position);
    }
    controls.update();
    controls.enableDamping = previousDamping;
  }, []);

  const applyHighlight = useCallback((partIndex: number | null) => {
    const runtime = runtimeRef.current;
    if (!runtime) return;
    runtime.partRoots.forEach((root, index) => {
      root.traverse((child) => {
        const mesh = child as THREE.Mesh;
        const materials = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
        for (const material of materials) {
          const standard = material as THREE.MeshStandardMaterial;
          if (!standard.emissive) continue;
          standard.emissive.setHex(index === partIndex ? ACCENT_HIGHLIGHT : 0x000000);
          standard.emissiveIntensity = index === partIndex ? 0.42 : 1;
        }
      });
    });
  }, []);

  const focusPart = useCallback((partIndex: number | null) => {
    setSelectedPart(partIndex);
    applyHighlight(partIndex);
  }, [applyHighlight]);

  const setPartHidden = useCallback((partIndex: number, hidden: boolean) => {
    const runtime = runtimeRef.current;
    if (!runtime) return;
    const root = runtime.partRoots.get(partIndex);
    if (root) root.visible = !hidden;
    setHiddenParts((previous) => {
      const next = new Set(previous);
      if (hidden) next.add(partIndex);
      else next.delete(partIndex);
      return next;
    });
  }, []);

  const setRenderMode = useCallback((mode: Model3dRenderMode) => {
    setRenderModeState(mode);
    const runtime = runtimeRef.current;
    if (!runtime) return;
    for (const root of runtime.roots) {
      root.traverse((child) => {
        const mesh = child as THREE.Mesh;
        if (!mesh.isMesh) return;
        const materials = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
        for (const material of materials) {
          const standard = material as THREE.MeshStandardMaterial & { userData: Record<string, unknown> };
          if (!('wireframe' in standard)) continue;
          standard.wireframe = mode === 'wireframe';
          if (mode === 'clay') {
            if (!standard.userData.viewerColor) {
              standard.userData.viewerColor = standard.color ? standard.color.getHex() : 0xffffff;
              if (standard.map) standard.userData.viewerMap = standard.map;
            }
            standard.color?.setHex(CLAY_COLOR);
            if ('map' in standard) standard.map = null;
          } else if (standard.userData.viewerColor) {
            standard.color?.setHex(standard.userData.viewerColor as number);
            if ('map' in standard && standard.userData.viewerMap) {
              standard.map = standard.userData.viewerMap as THREE.Texture;
            }
            delete standard.userData.viewerColor;
            delete standard.userData.viewerMap;
          }
          standard.needsUpdate = true;
        }
      });
    }
  }, []);

  /** Renders the current camera pose and returns a same-frame PNG data URL. */
  const capturePreview = useCallback((): string | null => {
    const runtime = runtimeRef.current;
    if (!runtime || runtime.disposed || runtime.roots.length === 0) return null;
    runtime.controls.update();
    runtime.renderer.render(runtime.scene, runtime.camera);
    try {
      return runtime.renderer.domElement.toDataURL('image/png');
    } catch (error) {
      logger.error('[Model3dViewer] preview capture failed', error);
      return null;
    }
  }, []);

  return {
    status,
    partStats,
    selectedPart,
    hiddenParts,
    renderMode,
    resetView,
    focusPart,
    setPartHidden,
    setRenderMode,
    capturePreview,
  };
}
