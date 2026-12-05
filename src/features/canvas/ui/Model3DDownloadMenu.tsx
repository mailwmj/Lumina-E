import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { UiPanel, UiTooltip } from '@/components/ui';
import { Download, FolderOpen } from '@/components/ui/icons';
import {
  downloadModel3dFile,
  downloadModel3dPartsZip,
  formatModel3dDownloadLabel,
  resolveModel3dDownloadFileName,
  resolveModel3dPartsZipFileName,
  type Model3dDownloadOption,
} from '@/features/canvas/application/model3dDownload';
import { MODEL3D_OPTION_ACTIVE_CLASS, MODEL3D_OPTION_IDLE_CLASS, MODEL3D_SEGMENTED_GROUP_CLASS } from './Model3DControls';
import { useSettingsStore } from '@/stores/settingsStore';

export interface Model3DDownloadMenuProps {
  nodeId: string;
  /** Actual files produced by this result (GLB plus requested extra formats). */
  options: readonly Model3dDownloadOption[];
  defaultFormat: string | null;
  /** Part model paths for split results; when set the menu exports a single parts zip. */
  partPaths?: readonly string[] | null;
  /** Fixed positioning for toolbar/viewer anchored menus. */
  className?: string;
  onClose: () => void;
}

/** Shared 3D download menu: format segment (only real files) + save-as + preset directories. */
export function Model3DDownloadMenu({
  nodeId, options, defaultFormat, partPaths, className = '', onClose,
}: Model3DDownloadMenuProps) {
  const { t } = useTranslation();
  const downloadPresetPaths = useSettingsStore((state) => state.downloadPresetPaths);
  const isSplit = Array.isArray(partPaths) && partPaths.length > 0;
  const [selectedFormat, setSelectedFormat] = useState<string>(() =>
    (defaultFormat && options.some((option) => option.format === defaultFormat)
      ? defaultFormat
      : options[0]?.format ?? 'glb'));
  const [isBusy, setIsBusy] = useState(false);

  useEffect(() => {
    setSelectedFormat(defaultFormat && options.some((option) => option.format === defaultFormat)
      ? defaultFormat
      : options[0]?.format ?? 'glb');
  }, [defaultFormat, options]);

  const selectedOption = options.find((option) => option.format === selectedFormat) ?? options[0] ?? null;
  const fileName = isSplit
    ? resolveModel3dPartsZipFileName(nodeId)
    : resolveModel3dDownloadFileName(nodeId, selectedOption?.format ?? 'glb');

  const runDownload = async (targetDir?: string) => {
    if (isBusy) return;
    setIsBusy(true);
    try {
      const result = isSplit
        ? await downloadModel3dPartsZip({ nodeId, partPaths: partPaths!, targetDir })
        : selectedOption
          ? await downloadModel3dFile({ nodeId, path: selectedOption.path, format: selectedOption.format, targetDir })
          : 'failed';
      if (result !== 'cancelled') onClose();
    } finally {
      setIsBusy(false);
    }
  };

  return (
    <UiPanel
      role="menu"
      aria-label={t('model3d.viewer.download')}
      className={`max-h-full min-w-[280px] overflow-y-auto p-2 ${className}`}
      onClick={(event) => event.stopPropagation()}
    >
      {isSplit ? (
        <div className="mb-1.5 flex items-center justify-between gap-2 border-b border-[var(--ui-border-soft)] px-2 pb-2 pt-0.5">
          <span className="text-xs font-medium text-text-dark">{t('model3d.download.allParts')}</span>
          <span className="truncate font-mono text-[10px] text-text-muted">{fileName}</span>
        </div>
      ) : (
        <div className="mb-1.5 flex items-center justify-between gap-2 border-b border-[var(--ui-border-soft)] pb-2">
          <span className="px-1 text-[11px] text-text-muted">{t('model3d.download.format')}</span>
          <div
            role="radiogroup"
            aria-label={t('model3d.download.format')}
            className={`flex-1 ${MODEL3D_SEGMENTED_GROUP_CLASS}`}
          >
            {options.map((option) => (
              <button
                key={option.format}
                type="button"
                role="radio"
                aria-checked={selectedFormat === option.format}
                onClick={() => setSelectedFormat(option.format)}
                className={`h-6 min-w-0 flex-1 truncate rounded-[7px] px-1 font-mono text-[11px] font-medium transition-colors ${
                  selectedFormat === option.format ? MODEL3D_OPTION_ACTIVE_CLASS : MODEL3D_OPTION_IDLE_CLASS
                }`}
              >
                {formatModel3dDownloadLabel(option.format)}
              </button>
            ))}
          </div>
        </div>
      )}

      <button
        type="button"
        disabled={isBusy || (!isSplit && !selectedOption)}
        onClick={() => { void runDownload(); }}
        className="flex h-9 w-full items-center gap-2 rounded-lg px-2.5 text-left text-sm text-text-dark transition-colors hover:bg-[var(--ui-hover)] disabled:cursor-not-allowed disabled:opacity-50"
      >
        <Download className="h-4 w-4 shrink-0" />
        <span>{t('nodeToolbar.saveAs')}</span>
      </button>

      {downloadPresetPaths.length > 0 ? (
        <div className="mt-1 space-y-1 border-t border-[var(--ui-border-soft)] pt-2">
          {downloadPresetPaths.map((path) => (
            <UiTooltip key={path} content={path} delay={200}>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => { void runDownload(path); }}
                className="flex h-9 w-full items-center gap-2 rounded-lg px-2.5 text-left text-xs text-text-dark transition-colors hover:bg-[var(--ui-hover)] disabled:cursor-not-allowed disabled:opacity-50"
              >
                <FolderOpen className="h-3.5 w-3.5 shrink-0 text-text-muted" />
                <span className="truncate font-mono">{path}</span>
              </button>
            </UiTooltip>
          ))}
        </div>
      ) : (
        <div className="mt-1 border-t border-[var(--ui-border-soft)] px-2.5 pt-2 text-xs text-text-muted">
          {t('nodeToolbar.noDownloadPresetPathsHint')}
        </div>
      )}
    </UiPanel>
  );
}
