import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { UiTooltip } from '@/components/ui';
import { X } from '@/components/ui/icons';
import { UI_CONTENT_OVERLAY_INSET_CLASS, UI_DIALOG_TRANSITION_MS } from '@/components/ui/motion';
import { useDialogTransition } from '@/components/ui/useDialogTransition';
import { useModalFocus } from '@/components/ui/useModalFocus';
import { AdvancedSettings } from '@/features/settings/AdvancedSettings';
import { AccountSettings } from '@/features/managed/AccountSettings';
import { CanvasAppearanceSettings } from '@/features/settings/CanvasAppearanceSettings';
import { ExternalAgentSettings } from '@/features/settings/ExternalAgentSettings';
import { FilesSettings } from '@/features/settings/FilesSettings';
import { GenerationSettings } from '@/features/settings/GenerationSettings';
import type { SettingsCategory } from '@/features/settings/settingsEvents';
import { SettingsOverview } from '@/features/settings/SettingsOverview';
import type { UpdateSettings } from '@/features/app-update/AppUpdateSettings';
import { useSettingsStore } from '@/stores/settingsStore';

interface SettingsDialogProps {
  isOpen: boolean;
  onClose: () => void;
  initialCategory?: SettingsCategory;
  appUpdate?: UpdateSettings;
}

// Grouped by task; `null` draws a divider.
const NAV_ITEMS: Array<SettingsCategory | null> = [
  'account',
  'overview',
  null,
  'generation',
  'canvasAppearance',
  'files',
  null,
  'integration',
  'advanced',
];

/** Every change is written to the store as it is made; there is no save step. */
export function SettingsDialog({
  isOpen,
  onClose,
  initialCategory = 'overview',
  appUpdate,
}: SettingsDialogProps) {
  const { t } = useTranslation();
  const externalAgentConnection = useSettingsStore((state) => state.externalAgentConnection);
  const setExternalAgentConnection = useSettingsStore((state) => state.setExternalAgentConnection);
  const [activeCategory, setActiveCategory] = useState<SettingsCategory>(initialCategory);
  const { shouldRender, isVisible } = useDialogTransition(isOpen, UI_DIALOG_TRANSITION_MS);
  const modalRef = useModalFocus(isOpen, shouldRender, onClose);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    setActiveCategory(initialCategory);
  }, [initialCategory, isOpen]);

  if (!shouldRender) return null;

  const categoryButtonClass = (category: SettingsCategory) =>
    `flex w-full items-center rounded-lg px-3 py-2 text-left text-sm transition-colors ${
      activeCategory === category
        ? 'bg-accent/14 font-semibold text-accent-ink'
        : 'text-text-muted hover:bg-[var(--ui-hover)] hover:text-text-dark'
    }`;

  return (
    <div className={`fixed ${UI_CONTENT_OVERLAY_INSET_CLASS} z-50 flex items-center justify-center`} {...(!isOpen ? { inert: '' } : {})}>
      <div
        className={`absolute inset-0 bg-black/65 transition-opacity duration-200 ${isVisible ? 'opacity-100' : 'opacity-0'}`}
        onClick={onClose}
      />
      <div className="relative w-[min(94vw,920px)]">
        <div
          ref={modalRef}
          role="dialog"
          aria-label={t('settings.title')}
          aria-modal="true"
          tabIndex={-1}
          className={`ui-panel relative mx-auto flex h-[min(84vh,720px)] w-full overflow-hidden border transition-opacity duration-200 ${isVisible ? 'opacity-100' : 'opacity-0'}`}
        >
          <UiTooltip content={t('common.close')}>
            <button
              type="button"
              aria-label={t('common.close')}
              onClick={onClose}
              className="absolute right-3 top-3 z-10 flex h-8 w-8 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-[var(--ui-hover)] hover:text-text-dark"
            >
              <X className="h-4 w-4" />
            </button>
          </UiTooltip>

          <div className="flex w-[200px] shrink-0 flex-col border-r border-[var(--ui-border-soft)] bg-[var(--ui-surface-field)]">
            <div className="px-5 py-4 text-base font-semibold leading-6">{t('settings.title')}</div>
            <nav aria-label={t('settings.title')} className="ui-scrollbar flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-2 py-1">
              {NAV_ITEMS.map((category, index) => (
                category === null ? (
                  <div key={`divider-${index}`} className="mx-3 my-2 border-t border-[var(--ui-border-soft)]" />
                ) : (
                  <button
                    key={category}
                    type="button"
                    aria-current={activeCategory === category ? 'page' : undefined}
                    onClick={() => setActiveCategory(category)}
                    className={categoryButtonClass(category)}
                  >
                    {t(`settings.category.${category}`)}
                  </button>
                )
              ))}
            </nav>
          </div>

          <div className="flex min-w-0 flex-1 flex-col">
            <div className="flex items-center justify-between gap-4 border-b border-[var(--ui-border-soft)] py-4 pl-6 pr-14">
              <h2 className="min-w-0 text-base font-semibold text-text-dark">
                {t(`settings.category.${activeCategory}`)}
              </h2>
              <span className="shrink-0 text-xs text-text-muted">{t('settings.autosaveHint')}</span>
            </div>

            <div key={activeCategory} className="ui-scrollbar min-h-0 flex-1 overflow-y-auto px-6">
              {activeCategory === 'account' && <AccountSettings onLoggedOut={onClose} />}
              {activeCategory === 'overview' && (
                <div className="py-6">
                  <SettingsOverview
                    appUpdate={appUpdate}
                    onNavigate={(target) => {
                      setActiveCategory(target.kind);
                    }}
                  />
                </div>
              )}
              {activeCategory === 'generation' && <GenerationSettings />}
              {activeCategory === 'canvasAppearance' && <CanvasAppearanceSettings />}
              {activeCategory === 'files' && <FilesSettings />}
              {activeCategory === 'integration' && (
                <ExternalAgentSettings
                  value={externalAgentConnection}
                  onChange={setExternalAgentConnection}
                />
              )}
              {activeCategory === 'advanced' && <AdvancedSettings />}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
