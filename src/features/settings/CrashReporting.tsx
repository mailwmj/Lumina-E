import { useEffect, useId, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';

import { UiCheckbox } from '@/components/ui';

export function CrashReporting() {
  const { t } = useTranslation();
  const hint = useId();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!isTauri()) return;
    let current = true;
    void invoke<boolean | null>('crash_reporting').then(
      value => { if (current) setEnabled(value); },
      () => { if (current) setFailed(true); },
    );
    return () => { current = false; };
  }, []);

  const change = async (value: boolean) => {
    setSaving(true);
    setFailed(false);
    try {
      await invoke('set_crash_reporting', { enabled: value });
      setEnabled(value);
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  };

  if (enabled === null && !failed) return null;
  return (
    <div className="space-y-1">
      {enabled !== null && (
        <label className="flex cursor-pointer items-center justify-between gap-6">
          <span>
            <span className="block text-sm font-medium text-text-dark">{t('logger.settings.shareCrashes')}</span>
            <span id={hint} className="mt-1 block text-xs leading-5 text-text-muted">{t('logger.settings.shareCrashesHint')}</span>
          </span>
          <UiCheckbox
            aria-label={t('logger.settings.shareCrashes')} aria-describedby={hint}
            checked={enabled} disabled={saving} className="shrink-0"
            onCheckedChange={value => void change(value)}
          />
        </label>
      )}
      {failed && <p role="alert" className="text-xs text-danger">{t('logger.settings.shareCrashesFailed')}</p>}
    </div>
  );
}
