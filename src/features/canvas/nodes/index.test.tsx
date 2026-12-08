// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  areCanvasNodePropsEqual,
  nodeTypes,
  wrapCanvasNodeComponent,
} from './index';

interface TestNodeProps {
  id: string;
  type: string;
  data: { label: string };
  selected: boolean;
  width?: number;
  height?: number;
  positionAbsoluteX: number;
  positionAbsoluteY: number;
  dragging: boolean;
  zIndex: number;
}

describe('canvas node memo comparator', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it('skips re-rendering when only ignored drag/position props change', () => {
    const renderSpy = vi.fn();
    const Wrapped = wrapCanvasNodeComponent((props: TestNodeProps) => {
      renderSpy(props);
      return <div>{props.data.label}</div>;
    });

    const sharedData = { label: 'node-a' };
    const baseProps: TestNodeProps = {
      id: 'n1',
      type: 'imageNode',
      data: sharedData,
      selected: true,
      width: 320,
      height: 240,
      positionAbsoluteX: 100,
      positionAbsoluteY: 200,
      dragging: false,
      zIndex: 1,
    };

    act(() => {
      root.render(<Wrapped {...baseProps} />);
    });
    expect(renderSpy).toHaveBeenCalledTimes(1);

    act(() => {
      root.render(
        <Wrapped
          {...baseProps}
          positionAbsoluteX={148}
          positionAbsoluteY={260}
          dragging
          zIndex={1000}
        />
      );
    });
    expect(renderSpy).toHaveBeenCalledTimes(1);
  });

  it('re-renders when data, selected, width, or height changes', () => {
    const renderSpy = vi.fn();
    const Wrapped = wrapCanvasNodeComponent((props: TestNodeProps) => {
      renderSpy(props);
      return <div>{props.data.label}</div>;
    });

    const baseProps: TestNodeProps = {
      id: 'n1',
      type: 'imageNode',
      data: { label: 'initial' },
      selected: false,
      width: 320,
      height: 240,
      positionAbsoluteX: 10,
      positionAbsoluteY: 20,
      dragging: false,
      zIndex: 0,
    };

    act(() => root.render(<Wrapped {...baseProps} />));
    expect(renderSpy).toHaveBeenCalledTimes(1);

    act(() => root.render(<Wrapped {...baseProps} data={{ label: 'updated' }} />));
    expect(renderSpy).toHaveBeenCalledTimes(2);

    const withUpdatedData = { ...baseProps, data: { label: 'updated' } };
    act(() => root.render(<Wrapped {...withUpdatedData} selected />));
    expect(renderSpy).toHaveBeenCalledTimes(3);

    const withSelected = { ...withUpdatedData, selected: true };
    act(() => root.render(<Wrapped {...withSelected} width={400} />));
    expect(renderSpy).toHaveBeenCalledTimes(4);

    const withWidth = { ...withSelected, width: 400 };
    act(() => root.render(<Wrapped {...withWidth} height={360} />));
    expect(renderSpy).toHaveBeenCalledTimes(5);
  });

  it('respects custom ignored prop sets when a node reads a prop like dragging', () => {
    const prev = { id: 'n1', dragging: false, positionAbsoluteX: 0 };
    const next = { id: 'n1', dragging: true, positionAbsoluteX: 50 };

    expect(areCanvasNodePropsEqual(prev, next)).toBe(true);
    expect(
      areCanvasNodePropsEqual(prev, next, new Set(['positionAbsoluteX', 'positionAbsoluteY', 'zIndex']))
    ).toBe(false);
  });

  it('wraps every registered nodeType with a custom memo comparator', () => {
    for (const Component of Object.values(nodeTypes)) {
      const memoComponent = Component as unknown as { compare?: unknown };
      expect(typeof memoComponent.compare).toBe('function');
    }
  });
});
