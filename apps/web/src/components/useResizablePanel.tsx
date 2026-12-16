import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';
import { readPreference, savePreference } from '../preferences';

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

/** Track a CSS media query without duplicating listeners in every panel. */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const update = () => setMatches(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, [query]);
  return matches;
}

/** Persist a panel boolean such as collapsed or maximized; restore it on load. */
export function usePersistentFlag(id: string, name: string, defaultValue = false) {
  const key = `home-monitoring-panel-${id}-${name}`;
  const [value, setValueState] = useState(() => {
    const stored = readPreference(key);
    return stored === null ? defaultValue : stored === '1';
  });
  const setValue = useCallback((next: boolean | ((current: boolean) => boolean)) => {
    setValueState(current => (typeof next === 'function' ? next(current) : next));
  }, []);
  useEffect(() => { savePreference(key, value ? '1' : '0'); }, [value, key]);
  return [value, setValue] as const;
}

/** Persist a panel's collapsed state; desktop panels restore it on load. */
export function usePersistentCollapse(id: string, defaultCollapsed = false) {
  return usePersistentFlag(id, 'collapsed', defaultCollapsed);
}

export type PanelAxis = 'x' | 'y';
export type PanelSide = 'left' | 'right' | 'top' | 'bottom';

export interface ResizablePanelOptions {
  /** Stable storage key, for example "agents-list". */
  id: string;
  /** Human readable panel name used in the separator label. */
  label: string;
  defaultSize: number;
  minSize: number;
  maxSize: number;
  /** x resizes width (side panels); y resizes height (top/bottom drawers). */
  axis?: PanelAxis;
  /** Edge the panel is anchored to. The handle sits on the opposite edge. */
  side?: PanelSide;
  /** Disable dragging on touch/mobile or while a panel is collapsed/maximized. */
  enabled?: boolean;
}

/**
 * Shared panel model: persisted size, pointer-captured drag resize, keyboard
 * resize (arrows, Home/End), and double-click reset. Panels render the returned
 * separator props on a PanelResizeHandle.
 */
export function useResizablePanel({
  id,
  label,
  defaultSize,
  minSize,
  maxSize,
  axis = 'x',
  side = axis === 'x' ? 'left' : 'top',
  enabled = true,
}: ResizablePanelOptions) {
  const key = `home-monitoring-panel-${id}-size`;
  const [size, setSizeState] = useState(() => {
    const stored = Number(readPreference(key));
    return Number.isFinite(stored) && stored > 0 ? clamp(stored, minSize, maxSize) : clamp(defaultSize, minSize, maxSize);
  });
  const [resizing, setResizing] = useState(false);
  const gesture = useRef<{ pointerId: number; element: HTMLDivElement; start: number; startSize: number; next: number; sign: number } | null>(null);
  const frame = useRef<number | null>(null);
  const sign = side === 'right' || side === 'bottom' ? -1 : 1;

  const persist = useCallback((value: number) => savePreference(key, String(value)), [key]);

  const commit = useCallback((next: number) => {
    const value = clamp(Math.round(next), minSize, maxSize);
    setSizeState(value);
    persist(value);
  }, [minSize, maxSize, persist]);

  const reset = useCallback(() => commit(defaultSize), [commit, defaultSize]);

  const finish = useCallback((restore = false) => {
    const current = gesture.current;
    gesture.current = null;
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
    setResizing(false);
    if (!current) return;
    if (restore) setSizeState(clamp(current.startSize, minSize, maxSize));
    else persist(current.next);
    if (current.element.hasPointerCapture(current.pointerId)) current.element.releasePointerCapture(current.pointerId);
  }, [minSize, maxSize, persist]);

  useEffect(() => { if (!enabled && gesture.current) finish(true); }, [enabled, finish]);

  useEffect(() => {
    if (!resizing) return;
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      finish(true);
    };
    window.addEventListener('keydown', escape, true);
    return () => window.removeEventListener('keydown', escape, true);
  }, [resizing, finish]);

  const move = useCallback((event: PointerEvent<HTMLDivElement>) => {
    const current = gesture.current;
    if (!current || current.pointerId !== event.pointerId) return;
    event.preventDefault();
    event.stopPropagation();
    const delta = (axis === 'x' ? event.clientX : event.clientY) - current.start;
    current.next = clamp(current.startSize + delta * current.sign, minSize, maxSize);
    if (frame.current === null) {
      frame.current = requestAnimationFrame(() => {
        frame.current = null;
        if (gesture.current) setSizeState(gesture.current.next);
      });
    }
  }, [axis, minSize, maxSize]);

  const separatorProps = {
    role: 'separator' as const,
    tabIndex: enabled ? 0 : -1,
    'aria-label': `Resize ${label}`,
    'aria-orientation': (axis === 'x' ? 'vertical' : 'horizontal') as 'vertical' | 'horizontal',
    'aria-valuemin': Math.round(minSize),
    'aria-valuemax': Math.round(maxSize),
    'aria-valuenow': Math.round(size),
    'data-resizing': resizing ? 'true' : undefined,
    onPointerDown: (event: PointerEvent<HTMLDivElement>) => {
      if (!enabled || gesture.current || event.button !== 0 || !event.isPrimary) return;
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.focus({ preventScroll: true });
      event.currentTarget.setPointerCapture(event.pointerId);
      gesture.current = {
        pointerId: event.pointerId,
        element: event.currentTarget,
        start: axis === 'x' ? event.clientX : event.clientY,
        startSize: size,
        next: size,
        sign,
      };
      setResizing(true);
    },
    onPointerMove: move,
    onPointerUp: (event: PointerEvent<HTMLDivElement>) => {
      if (gesture.current?.pointerId !== event.pointerId) return;
      move(event);
      finish();
    },
    onPointerCancel: (event: PointerEvent<HTMLDivElement>) => {
      if (gesture.current?.pointerId === event.pointerId) finish(true);
    },
    onLostPointerCapture: (event: PointerEvent<HTMLDivElement>) => {
      if (gesture.current?.pointerId === event.pointerId) finish(true);
    },
    onClick: (event: MouseEvent<HTMLDivElement>) => { event.preventDefault(); event.stopPropagation(); },
    onDoubleClick: (event: MouseEvent<HTMLDivElement>) => { event.preventDefault(); event.stopPropagation(); reset(); },
    onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
      if (!enabled || gesture.current) return;
      const step = event.shiftKey ? 80 : 20;
      const decrease = axis === 'x' ? 'ArrowLeft' : 'ArrowUp';
      const increase = axis === 'x' ? 'ArrowRight' : 'ArrowDown';
      let next: number | null = null;
      if (event.key === 'Home') next = minSize;
      else if (event.key === 'End') next = maxSize;
      else if (event.key === decrease) next = size - step * sign;
      else if (event.key === increase) next = size + step * sign;
      if (next === null) return;
      event.preventDefault();
      event.stopPropagation();
      commit(next);
    },
  };

  return { size, setSize: commit, reset, resizing, separatorProps };
}

export function PanelResizeHandle({ side, separator, className = '' }: {
  side: PanelSide;
  separator: ReturnType<typeof useResizablePanel>['separatorProps'];
  className?: string;
}) {
  return <div className={`panel-resize-handle panel-resize-handle-${side}${className ? ` ${className}` : ''}`} {...separator} />;
}
