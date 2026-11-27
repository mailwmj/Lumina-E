import { describe, expect, it } from 'vitest';

import { CANVAS_NODE_TYPES, type CanvasNodeType } from './canvasNodes';
import {
  canvasNodeDefinitions,
  getAgentCreatableNodeTypes,
  getConnectMenuNodeTypes,
  getMenuNodeDefinitions,
} from './nodeRegistry';

const HIDDEN_AUDIO_VIDEO_NODE_TYPES: readonly CanvasNodeType[] = [
  CANVAS_NODE_TYPES.videoSingle,
  CANVAS_NODE_TYPES.videoFrame,
  CANVAS_NODE_TYPES.seedanceAutoVideo,
  CANVAS_NODE_TYPES.sd2VideoGen,
  CANVAS_NODE_TYPES.exportVideo,
  CANVAS_NODE_TYPES.audioUpload,
  CANVAS_NODE_TYPES.videoUpload,
  CANVAS_NODE_TYPES.audioUploadRef,
  CANVAS_NODE_TYPES.videoUploadRef,
];

describe('nodeRegistry menu, connect menu, and agent visibility', () => {
  it('keeps the canvas creation menu free of audio and video nodes', () => {
    const menuTypes = getMenuNodeDefinitions().map((definition) => definition.type);
    expect(menuTypes).toEqual([
      CANVAS_NODE_TYPES.upload,
      CANVAS_NODE_TYPES.imageEdit,
      CANVAS_NODE_TYPES.textGeneration,
      CANVAS_NODE_TYPES.storyboardGen,
      CANVAS_NODE_TYPES.textAnnotation,
    ]);
    for (const hiddenType of HIDDEN_AUDIO_VIDEO_NODE_TYPES) {
      expect(menuTypes).not.toContain(hiddenType);
    }
  });

  it('hides all audio and video nodes from both connect menu directions and agent creatable list', () => {
    const fromSource = getConnectMenuNodeTypes('source');
    const fromTarget = getConnectMenuNodeTypes('target');
    const agentCreatable = getAgentCreatableNodeTypes();

    for (const hiddenType of HIDDEN_AUDIO_VIDEO_NODE_TYPES) {
      const def = canvasNodeDefinitions[hiddenType];
      expect(def.visibleInMenu).toBe(false);
      expect(def.connectivity.connectMenu.fromSource).toBe(false);
      expect(def.connectivity.connectMenu.fromTarget).toBe(false);
      expect(def.agent.creatable).toBe(false);
      expect(fromSource).not.toContain(hiddenType);
      expect(fromTarget).not.toContain(hiddenType);
      expect(agentCreatable).not.toContain(hiddenType);
    }
  });
});
