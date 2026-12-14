import { useState } from 'react';
import { open } from '@tauri-apps/plugin-dialog';
import { useTranslation } from 'react-i18next';

import { UiButton, UiInput, UiTooltip } from '@/components/ui';
import { FolderOpen, Plus, Trash2 } from '@/components/ui/icons';
import { SettingsCheckboxCard } from '@/features/settings/SettingsCheckboxCard';
import { SettingsPageSection } from '@/features/settings/SettingsPageSection';
import { logger } from '@/lib/logger';
import { MAX_DOWNLOAD_PRESET_PATHS, useSettingsStore } from '@/stores/settingsStore';

export function FilesSettings() {
  const { t } = useTranslation();
  const useUploadFilenameAsNodeTitle = useSettingsStore((state) => state.useUploadFilenameAsNodeTitle);
  const setUseUploadFilenameAsNodeTitle = useSettingsStore((state) => state.setUseUploadFilenameAsNodeTitle);
  const downloadPresetPaths = useSettingsStore((state) => state.downloadPresetPaths);
  const setDownloadPresetPaths = useSettingsStore((state) => state.setDownloadPresetPaths);
  const [pathInput, setPathInput] = useState('');
  const [pickerFailed, setPickerFailed] = useState(false);
  const isFull = downloadPresetPaths.length >= MAX_DOWNLOAD_PRESET_PATHS;
  const trimmedPath = pathInput.trim();
  const canAdd = !isFull && trimmedPath.length > 0 && !downloadPresetPaths.includes(trimmedPath);
  const addPath = (path: string) => setDownloadPresetPaths([...downloadPresetPaths, path]);

  const handleAddFromInput = () => {
    if (!canAdd) {
      return;
    }
    setPickerFailed(false);
    addPath(trimmedPath);
    setPathInput('');
  };

  const handlePickFolder = async () => {
    setPickerFailed(false);
    try {
      const selected = await open({ directory: true, multiple: false });
      if (!selected || Array.isArray(selected)) {
        return;
      }
      addPath(selected);
    } catch (error) {
      setPickerFailed(true);
      logger.error('Failed to pick download path', error);
    }
  };

  return (
    <div>
      <SettingsPageSection title={t('settings.sectionUpload')}>
        <SettingsCheckboxCard
          checked={useUploadFilenameAsNodeTitle}
          onCheckedChange={setUseUploadFilenameAsNodeTitle}
          title={t('settings.useUploadFilenameAsNodeTitle')}
          description={t('settings.useUploadFilenameAsNodeTitleDesc')}
        />
      </SettingsPageSection>

      <SettingsPageSection title={t('settings.sectionDownload')}>
        <div>
          <div className="flex items-center justify-between">
            <label htmlFor="download-path" className="text-sm font-medium text-text-dark">
              {t('settings.downloadPresetPaths')}
            </label>
            <span className="text-xs tabular-nums text-text-muted">
              {downloadPresetPaths.length} / {MAX_DOWNLOAD_PRESET_PATHS}
            </span>
          </div>
          <p className="mt-1 text-xs leading-5 text-text-muted">{t('settings.downloadPresetPathsDesc')}</p>
        </div>

        <div className="flex items-center gap-2">
          <UiInput
            id="download-path"
            value={pathInput}
            disabled={isFull}
            onChange={(event) => setPathInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) handleAddFromInput();
            }}
            placeholder={t('settings.downloadPathPlaceholder')}
            className="h-9 min-w-0 flex-1 text-sm"
          />
          <UiButton
            type="button"
            size="sm"
            variant="primary"
            className="h-9 shrink-0 gap-1.5"
            disabled={!canAdd}
            onClick={handleAddFromInput}
          >
            <Plus size={15} />
            {t('settings.addPath')}
          </UiButton>
          <UiButton
            type="button"
            size="sm"
            className="h-9 shrink-0 gap-1.5"
            disabled={isFull}
            onClick={() => void handlePickFolder()}
          >
            <FolderOpen size={15} />
            {t('settings.chooseFolder')}
          </UiButton>
        </div>
        {pickerFailed && <p role="alert" className="text-xs text-danger">{t('settings.folderPickerFailed')}</p>}

        <div className="space-y-2">
          {downloadPresetPaths.length > 0 ? (
            downloadPresetPaths.map((path) => (
              <div
                key={path}
                className="flex items-center gap-3 rounded-lg border border-[var(--ui-border-soft)] pl-3 pr-2 py-2"
              >
                <FolderOpen size={16} className="shrink-0 text-text-muted" />
                <span title={path} className="select-text truncate text-sm text-text-dark">{path}</span>
                <UiTooltip content={t('common.delete')}>
                  <button
                    type="button"
                    aria-label={t('common.delete')}
                    className="ml-auto inline-flex h-7 w-7 shrink-0 items-center justify-center rounded text-text-muted transition-colors hover:bg-[var(--ui-hover)] hover:text-danger"
                    onClick={() => setDownloadPresetPaths(downloadPresetPaths.filter((value) => value !== path))}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </UiTooltip>
              </div>
            ))
          ) : (
            <div className="flex flex-col items-center gap-2.5 rounded-xl border border-dashed border-[var(--ui-border-strong)] py-7 text-sm text-text-muted">
              <FolderOpen size={24} />
              {t('settings.noDownloadPresetPaths')}
            </div>
          )}
        </div>
      </SettingsPageSection>
    </div>
  );
}
