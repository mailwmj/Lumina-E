import { isDesktop } from '@/platform/runtime';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { UiTooltip } from '@/components/ui';
import {
  Blocks, Brush, Check, FolderOpen, Info, LayoutGrid, MessageCircle, Settings,
  SlidersHorizontal, User, Wand2, X,
} from '@/components/ui/icons';
import { UI_CONTENT_OVERLAY_INSET_CLASS, UI_DIALOG_TRANSITION_MS } from '@/components/ui/motion';
import { useDialogTransition } from '@/components/ui/useDialogTransition';
import { useModalFocus } from '@/components/ui/useModalFocus';
import { AboutSettings } from '@/features/settings/AboutSettings';
import { AdvancedSettings } from '@/features/settings/AdvancedSettings';
import { AccountSettings } from '@/features/managed/AccountSettings';
import { CanvasAppearanceSettings } from '@/features/settings/CanvasAppearanceSettings';
import { ExternalAgentSettings } from '@/features/settings/ExternalAgentSettings';
import { FeedbackSettings } from '@/features/settings/FeedbackSettings';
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

const navigation: readonly (readonly SettingsCategory[])[] = isDesktop() ? [
  ['account', 'overview'],
  ['generation', 'canvasAppearance', 'files', 'integration', 'advanced'],
  ['feedback', 'about'],
] : [['canvasAppearance', 'generation', 'advanced']];

const icons = {
  account: User,
  overview: LayoutGrid,
  generation: Wand2,
  canvasAppearance: Brush,
  files: FolderOpen,
  integration: Blocks,
  advanced: SlidersHorizontal,
  feedback: MessageCircle,
  about: Info,
} satisfies Record<SettingsCategory, typeof User>;

export function SettingsDialog({
  isOpen,
  onClose,
  initialCategory = 'overview',
  appUpdate,
}: SettingsDialogProps) {
  const { t } = useTranslation();
  const externalAgentConnection = useSettingsStore((state) => state.externalAgentConnection);
  const setExternalAgentConnection = useSettingsStore((state) => state.setExternalAgentConnection);
  const category = isDesktop() || navigation[0].includes(initialCategory) ? initialCategory : 'canvasAppearance';
  const [activeCategory, setActiveCategory] = useState<SettingsCategory>(category);
  const { shouldRender, isVisible } = useDialogTransition(isOpen, UI_DIALOG_TRANSITION_MS);
  const modalRef = useModalFocus(isOpen, shouldRender, onClose);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    setActiveCategory(category);
  }, [category, isOpen]);

  if (!shouldRender) return null;

  const categoryTitle = (key: SettingsCategory) => !isDesktop() && key === 'canvasAppearance'
    ? t('settings.sectionCanvas') : t(`settings.category.${key}`);
  const autoSaves = !isDesktop() || navigation[1].includes(activeCategory);

  return (
    <div className={`fixed ${UI_CONTENT_OVERLAY_INSET_CLASS} z-50 flex items-center justify-center`} {...(!isOpen ? { inert: '' } : {})}>
      <div
        className={`absolute inset-0 bg-black/45 backdrop-blur-[3px] transition-opacity duration-200 ${isVisible ? 'opacity-100' : 'opacity-0'}`}
        onClick={onClose}
      />
      <div className="relative w-[min(95vw,960px)]">
        <div
          ref={modalRef}
          role="dialog"
          aria-label={t('settings.title')}
          aria-modal="true"
          tabIndex={-1}
          className={`settings-dialog ui-panel relative mx-auto flex h-[min(88vh,680px)] w-full overflow-hidden !rounded-2xl border !shadow-2xl transition-opacity duration-200 ${isVisible ? 'opacity-100' : 'opacity-0'}`}
        >
          <UiTooltip content={t('common.close')}>
            <button
              type="button"
              aria-label={t('common.close')}
              onClick={onClose}
              className="absolute right-4 top-4 z-10 flex h-8 w-8 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-[var(--ui-hover)] hover:text-text-dark"
            >
              <X className="h-4 w-4" />
            </button>
          </UiTooltip>

          <aside className="flex w-[214px] shrink-0 flex-col border-r border-[var(--ui-border-soft)] bg-[var(--ui-surface-field)]">
            <div className="flex h-16 shrink-0 items-center gap-2.5 px-6 text-base font-semibold">
              <Settings size={19} />
              {t('settings.title')}
            </div>
            <nav aria-label={t('settings.title')} className="ui-scrollbar flex min-h-0 flex-1 flex-col overflow-y-auto px-3 pb-3">
              {navigation.map((group, index) => (
                <div
                  key={group[0]}
                  className={`space-y-1 py-2 ${index > 0 ? 'border-t border-[var(--ui-border-soft)]' : ''} ${index === 2 ? 'mt-auto pb-0' : ''}`}
                >
                  {group.map((category) => {
                    const Icon = icons[category];
                    const active = category === activeCategory;
                    return (
                      <button
                        key={category}
                        type="button"
                        aria-current={active ? 'page' : undefined}
                        onClick={() => setActiveCategory(category)}
                        className={`flex h-10 w-full items-center gap-3 rounded-[10px] px-3 text-left text-sm transition-colors ${
                          active
                            ? 'bg-accent/15 font-semibold text-accent-ink'
                            : 'text-text-muted hover:bg-[var(--ui-hover)] hover:text-text-dark'
                        }`}
                      >
                        <Icon size={18} strokeWidth={active ? 2.1 : 1.7} />
                        {categoryTitle(category)}
                      </button>
                    );
                  })}
                </div>
              ))}
            </nav>
          </aside>

          <div className="flex min-w-0 flex-1 flex-col">
            <div className="flex h-16 shrink-0 items-center justify-between gap-4 border-b border-[var(--ui-border-soft)] pl-8 pr-16">
              <h2 className="text-lg font-semibold tracking-tight text-text-dark">
                {categoryTitle(activeCategory)}
              </h2>
              {autoSaves && (
                <span className="flex items-center gap-1.5 text-xs text-text-muted">
                  <Check size={15} />
                  {t('settings.autosaveHint')}
                </span>
              )}
            </div>

            <div key={activeCategory} className="ui-scrollbar min-h-0 flex-1 overflow-y-auto overscroll-contain px-8">
              {activeCategory === 'account' && <AccountSettings onLoggedOut={onClose} />}
              {activeCategory === 'overview' && <SettingsOverview onNavigate={setActiveCategory} />}
              {activeCategory === 'about' && <AboutSettings update={appUpdate} onFeedback={() => setActiveCategory('feedback')} />}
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
              {activeCategory === 'feedback' && <FeedbackSettings onDone={onClose} />}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
