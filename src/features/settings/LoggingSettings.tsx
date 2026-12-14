import { useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';

import { UiButton, UiCheckbox, UiInput, UiSelect } from '@/components/ui';
import { Copy, FolderOpen, RotateCcw } from '@/components/ui/icons';
import { getLogConfig, resetLogConfig, setLogConfig, useLogStore } from '@/lib/logger';

export function LoggingSettings(): JSX.Element {
  const { t } = useTranslation();
  const [result, setResult] = useState<'copied' | 'resetDone' | 'openFolderError' | 'copyFailed' | null>(null);
  const [config, setLocal] = useState(getLogConfig());
  const [moduleText, setModuleText] = useState(
    Object.entries(config.moduleLevels).map(([key, value]) => `${key}=${value}`).join(',')
  );

  const commitModuleText = (text: string) => {
    setModuleText(text);
    const moduleLevels: Record<string, 'debug' | 'info' | 'warn' | 'error'> = {};
    for (const part of text.split(',').map((value) => value.trim()).filter(Boolean)) {
      const [key, value] = part.split('=');
      if (key && (value === 'debug' || value === 'info' || value === 'warn' || value === 'error')) {
        moduleLevels[key] = value;
      }
    }
    setLogConfig({ moduleLevels });
    setLocal(getLogConfig());
  };

  return (
    <div className="space-y-5">
      <div className="grid gap-4 sm:grid-cols-[10rem_1fr]">
        <label className="block">
          <span className="mb-1.5 block text-xs font-medium text-text-dark">
            {t('logger.settings.globalLevel')}
          </span>
          <UiSelect
            className="h-9 w-full font-mono text-sm"
            value={config.level}
            onChange={(event) => {
              setLogConfig({ level: event.target.value as 'debug' | 'info' | 'warn' | 'error' });
              setLocal(getLogConfig());
            }}
          >
            <option value="debug">debug</option>
            <option value="info">info</option>
            <option value="warn">warn</option>
            <option value="error">error</option>
          </UiSelect>
        </label>

        <label className="block">
          <span className="mb-1.5 block text-xs font-medium text-text-dark">
            {t('logger.settings.moduleOverride')}
          </span>
          <UiInput
            type="text"
            className="h-9 w-full font-mono text-sm"
            value={moduleText}
            onChange={(event) => commitModuleText(event.target.value)}
            placeholder={t('logger.settings.moduleOverridePlaceholder')}
          />
          <span className="mt-1.5 block text-xs leading-5 text-text-muted">
            {t('logger.settings.moduleOverrideHint')}
          </span>
        </label>
      </div>

      <div className="flex flex-wrap gap-4 border-y border-[var(--ui-border-soft)] py-4">
        {([
          ['console', 'logger.settings.consoleOutput'],
          ['persist', 'logger.settings.persist'],
          ['consoleTimestamps', 'logger.settings.consoleTimestamps'],
        ] as const).map(([key, labelKey]) => (
          <label key={key} className="flex cursor-pointer items-center gap-2 text-sm text-text-dark">
            <UiCheckbox
              aria-label={t(labelKey)}
              checked={config[key]}
              onCheckedChange={(checked) => {
                setLogConfig({ [key]: checked });
                setLocal(getLogConfig());
              }}
            />
            <span>{t(labelKey)}</span>
          </label>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <UiButton
          size="sm"
          className="gap-1.5"
          onClick={async () => {
            try {
              setResult(null);
              await invoke('open_log_dir');
            } catch {
              setResult('openFolderError');
            }
          }}
        >
          <FolderOpen size={15} />
          {t('logger.settings.openFolder')}
        </UiButton>
        <UiButton
          size="sm"
          className="gap-1.5"
          onClick={async () => {
            const entries = useLogStore.getState().snapshot().slice(-100);
            try {
              await navigator.clipboard.writeText(
                entries.map((entry) => `[${entry.level}] ${entry.target}: ${entry.message}`).join('\n')
              );
              setResult('copied');
            } catch {
              setResult('copyFailed');
            }
          }}
        >
          <Copy size={15} />
          {t('logger.settings.copyAll')}
        </UiButton>
        <UiButton
          size="sm"
          className="gap-1.5"
          onClick={() => {
            resetLogConfig();
            setLocal(getLogConfig());
            setModuleText('');
            setResult('resetDone');
          }}
        >
          <RotateCcw size={15} />
          {t('logger.settings.reset')}
        </UiButton>
        {result && (
          <span role="status" className={`text-xs ${result === 'openFolderError' || result === 'copyFailed' ? 'text-danger' : 'text-text-muted'}`}>
            {result === 'copied' ? t('common.copied') : t(`logger.settings.${result}`)}
          </span>
        )}
      </div>
    </div>
  );
}
