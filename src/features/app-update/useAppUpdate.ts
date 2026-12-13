import { useCallback, useEffect, useRef, useState } from 'react';

import type { CanvasNode } from '@/features/canvas/domain/canvasNodes';
import { logger } from '@/lib/logger';
import {
  checkAppUpdate, downloadAppUpdate, installAppUpdate, listenToUpdateProgress,
  type UpdateError, type UpdateInfo, type UpdateProgress,
} from './appUpdateIpc';

const FIRST_CHECK_MS = 30_000;
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

export type UpdateNotice =
  | { phase: 'offered'; info: UpdateInfo; error?: UpdateError }
  | { phase: 'downloading'; info: UpdateInfo; progress: UpdateProgress }
  | { phase: 'ready'; info: UpdateInfo; deferred: boolean; error?: UpdateError | 'save_failed' }
  | { phase: 'installing'; info: UpdateInfo };

export type CheckFeedback = { info: UpdateInfo | null } | { error: UpdateError };

export function useAppUpdate({ activeNodes, flush }: { activeNodes: () => readonly CanvasNode[]; flush: () => Promise<boolean> }) {
  const [notice, setNotice] = useState<UpdateNotice | null>(null);
  const [feedback, setFeedback] = useState<CheckFeedback | null>(null);
  const [checking, setChecking] = useState(false);
  const [confirming, setConfirming] = useState<UpdateInfo | null>(null);
  const dismissed = useRef(new Set<string>());
  const action = useRef<'idle' | 'confirming' | 'running'>('idle');
  const inFlightCheck = useRef<ReturnType<typeof checkAppUpdate> | null>(null);
  const disposeProgress = useRef<(() => void) | null>(null);

  useEffect(() => () => disposeProgress.current?.(), []);

  const check = useCallback(async (manual: boolean) => {
    if (action.current !== 'idle') return;
    setChecking(true);
    if (manual) setFeedback(null);
    const result = await (inFlightCheck.current ??= checkAppUpdate());
    inFlightCheck.current = null;
    setChecking(false);
    if (!result.ok) {
      if (manual) setFeedback({ error: result.code });
      return;
    }
    const info = result.value;
    if (manual) setFeedback({ info });
    setNotice((current) => {
      if (!info || dismissed.current.has(info.version)) return null;
      if (current?.info.version !== info.version) return { phase: 'offered', info };
      return manual && current.phase === 'ready' ? { ...current, deferred: false } : current;
    });
  }, []);

  useEffect(() => {
    if (import.meta.env.DEV) return;
    let periodic: number | undefined;
    const first = window.setTimeout(() => {
      void check(false);
      periodic = window.setInterval(() => void check(false), CHECK_INTERVAL_MS);
    }, FIRST_CHECK_MS);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(periodic);
    };
  }, [check]);

  function later(current: Extract<UpdateNotice, { phase: 'offered' | 'ready' }>) {
    if (current.phase === 'ready') {
      setNotice({ ...current, deferred: true });
    } else {
      dismissed.current.add(current.info.version);
      setNotice(null);
    }
  }

  function beginAction(from: 'idle' | 'confirming', to: 'confirming' | 'running') {
    if (action.current !== from || inFlightCheck.current) return false;
    action.current = to;
    return true;
  }

  async function download(info: UpdateInfo) {
    if (!beginAction('idle', 'running')) return;
    setNotice({ phase: 'downloading', info, progress: { downloaded: 0, total: null } });
    let active = true;
    const registration = listenToUpdateProgress((progress) => {
      if (active) setNotice({ phase: 'downloading', info, progress });
    });
    const dispose = () => {
      active = false;
      void registration.then(async (listener) => {
        if (listener.ok) await listener.value();
      }).catch(() => logger.warn('Failed to remove app update progress listener'));
    };
    disposeProgress.current = dispose;
    const listener = await registration;
    if (!active) return;
    const result = listener.ok ? await downloadAppUpdate() : listener;
    if (!active) return;
    dispose();
    disposeProgress.current = null;
    setNotice(result.ok ? { phase: 'ready', info, deferred: false } : { phase: 'offered', info, error: result.code });
    action.current = 'idle';
  }

  async function install(info: UpdateInfo, from: 'idle' | 'confirming') {
    if (!beginAction(from, 'running')) return;
    setConfirming(null);
    setNotice({ phase: 'installing', info });
    const saved = await flush().catch(() => {
      logger.error('App update cancelled after project persistence failed');
      return false;
    });
    const result = saved ? await installAppUpdate() : { ok: false, code: 'save_failed' } as const;
    if (!result.ok) {
      setNotice({ phase: 'ready', info, deferred: false, error: result.code });
      action.current = 'idle';
    }
  }

  function restart(info: UpdateInfo) {
    if (!activeNodes().some(({ data }) => data.isGenerating === true)) {
      void install(info, 'idle');
    } else if (beginAction('idle', 'confirming')) {
      setConfirming(info);
    }
  }

  function cancelRestart() {
    if (action.current !== 'confirming') return;
    action.current = 'idle';
    setConfirming(null);
  }

  return { notice, checking, feedback, confirming, check, later, download, restart, install, cancelRestart };
}

export type AppUpdateController = ReturnType<typeof useAppUpdate>;