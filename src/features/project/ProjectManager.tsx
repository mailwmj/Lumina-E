import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Blocks, Plus, Search, Settings, AlertTriangle, Crop, Loader2, X } from '@/components/ui/icons';
import { isDesktop } from '@/platform/runtime';
import { NodeFlowIllustration } from '@/components/ui/NodeFlowIllustration';
import { useProjectStore } from '@/stores/projectStore';
import { UI_CONTENT_OVERLAY_INSET_CLASS } from '@/components/ui/motion';
import { UiButton, UiIconButton, UiInput, UiModal, UiSelect } from '@/components/ui';
import { RenameDialog } from './RenameDialog';
import { ProjectCard } from './ProjectCard';

type ProjectSortField = 'name' | 'createdAt' | 'updatedAt';
type SortDirection = 'asc' | 'desc';

interface DeleteConfirmDialogProps {
  isOpen: boolean;
  projectName: string;
  onClose: () => void;
  onConfirm: () => void;
}

function DeleteConfirmDialog({
  isOpen,
  projectName,
  onClose,
  onConfirm,
}: DeleteConfirmDialogProps) {
  const { t } = useTranslation();

  return (
    <UiModal
      isOpen={isOpen}
      title={t('project.deleteConfirmTitle')}
      closeLabel={t('common.close')}
      onClose={onClose}
      widthClassName="w-[420px] max-w-[calc(100vw-24px)]"
      footer={(
        <>
          <UiButton onClick={onClose}>{t('common.cancel')}</UiButton>
          <UiButton
            variant="danger"
            onClick={() => {
              onConfirm();
              onClose();
            }}
          >
            {t('project.deleteConfirmButton')}
          </UiButton>
        </>
      )}
    >
      <div className="flex items-start gap-3">
        <AlertTriangle className="h-5 w-5 shrink-0 text-danger" />
        <p className="min-w-0 break-words text-sm leading-normal text-text-muted">
          {t('project.deleteConfirmMessage', { name: projectName })}
        </p>
      </div>
    </UiModal>
  );
}

interface ProjectManagerProps {
  onSettingsClick?: () => void;
  onOpenBatchCrop?: () => void;
}

export function ProjectManager({ onOpenBatchCrop, onSettingsClick }: ProjectManagerProps) {
  const { t, i18n } = useTranslation();
  const [showRenameDialog, setShowRenameDialog] = useState(false);
  const [editingProjectId, setEditingProjectId] = useState<string | null>(null);
  const [editingProjectName, setEditingProjectName] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; name: string } | null>(null);
  const [sortField, setSortField] = useState<ProjectSortField>('updatedAt');
  const [sortDirection, setSortDirection] = useState<SortDirection>('desc');
  const searchRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  type OpenTarget = { id: string; name: string; mode: 'normal' | 'safe' };
  const [openError, setOpenError] = useState<OpenTarget | null>(null);
  const openingTarget = useRef<OpenTarget | null>(null);

  const {
    projects, isOpeningProject, createProject, deleteProject, renameProject, openProject,
    isHydrated, projectActionError,
  } = useProjectStore();
  const web = !isDesktop();
  const pending = web && !isHydrated;
  const showLibraryTools = web || projects.length > 0;

  useEffect(() => useProjectStore.subscribe((state, previous) => {
    if (previous.isOpeningProject && !state.isOpeningProject && openingTarget.current) {
      if (!state.currentProjectId) setOpenError(openingTarget.current);
      openingTarget.current = null;
    }
  }), []);

  const handleOpen = (project: OpenTarget) => {
    setOpenError(null);
    openingTarget.current = project;
    if (project.mode === 'safe') openProject(project.id, 'safe');
    else openProject(project.id);
  };

  const handleCreateProject = () => {
    setEditingProjectId(null);
    setEditingProjectName('');
    setShowRenameDialog(true);
  };

  const handleRenameClick = (id: string, name: string) => {
    setEditingProjectId(id);
    setEditingProjectName(name);
    setShowRenameDialog(true);
  };

  const handleConfirmDelete = () => {
    if (deleteTarget) {
      deleteProject(deleteTarget.id);
      setDeleteTarget(null);
    }
  };

  const handleConfirm = (name: string) => {
    if (editingProjectId) {
      renameProject(editingProjectId, name);
    } else {
      createProject(name);
    }
  };

  const clearSearch = () => {
    setQuery('');
    searchRef.current?.focus();
  };

  const sortedProjects = useMemo(() => {
    const normalizedQuery = query.trim().toLocaleLowerCase(i18n.language);
    const list = projects.filter((project) => project.name.toLocaleLowerCase(i18n.language).includes(normalizedQuery));
    const direction = sortDirection === 'asc' ? 1 : -1;

    list.sort((a, b) => {
      if (sortField === 'name') {
        return a.name.localeCompare(b.name, i18n.language, { sensitivity: 'base' }) * direction;
      }

      const left = sortField === 'createdAt' ? a.createdAt : a.updatedAt;
      const right = sortField === 'createdAt' ? b.createdAt : b.updatedAt;
      return (left - right) * direction;
    });

    return list;
  }, [projects, query, sortDirection, sortField, i18n.language]);

  return (
    <div className="project-library ui-scrollbar h-full overflow-y-auto bg-bg-dark px-8 py-8 lg:px-12 xl:px-16">
      <div className="mx-auto flex min-h-full max-w-screen-2xl flex-col">
        <header className="mb-6 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-baseline gap-3">
            <h1 className="text-2xl font-semibold leading-tight tracking-tight">{t(web ? 'settings.sectionCanvas' : 'project.title')}</h1>
            {!pending && showLibraryTools && (
              <p role="status" className="text-sm tabular-nums text-text-muted">
                {web ? sortedProjects.length : query.trim()
                  ? t('project.resultCount', { count: sortedProjects.length, total: projects.length })
                  : t('project.total', { count: projects.length })}
              </p>
            )}
          </div>
          <div className="flex items-center gap-3">
            {web && onSettingsClick && (
              <UiIconButton label={t('settings.title')} onClick={onSettingsClick}>
                <Settings size={16} />
              </UiIconButton>
            )}
            {onOpenBatchCrop && (
              <UiButton type="button" disabled={isOpeningProject} onClick={onOpenBatchCrop} className="gap-2">
                <Crop className="h-4 w-4" />
                {t('batchCrop.entry')}
              </UiButton>
            )}
            {showLibraryTools && (
              <UiButton type="button" size={web ? 'sm' : 'md'} disabled={pending || isOpeningProject} variant="primary" onClick={handleCreateProject} className="gap-2">
                <Plus className="h-4 w-4" />
                {t('project.newProject')}
              </UiButton>
            )}
          </div>
        </header>

        {showLibraryTools && (
          <div className="library-tools mb-4 flex flex-wrap items-center justify-between gap-4">
            <div className="relative min-w-0 max-w-sm flex-1 basis-60">
              <Search className="pointer-events-none absolute left-3 top-3 h-4 w-4 text-text-muted" />
              <UiInput
                ref={searchRef}
                type="search"
                aria-label={t('project.search')}
                placeholder={t('project.search')}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                disabled={pending || isOpeningProject}
                className="h-10 px-10 [&::-webkit-search-cancel-button]:hidden"
              />
              {query && (
                <button
                  type="button"
                  aria-label={t('project.clearSearch')}
                  disabled={pending || isOpeningProject}
                  onClick={clearSearch}
                  className="absolute right-1 top-1 grid h-8 w-8 place-items-center rounded-md text-text-muted transition-colors hover:bg-[var(--ui-hover)] hover:text-text-dark"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>
            <div className="flex items-center gap-2">
              <UiSelect
                aria-label={t('project.sortBy')}
                value={sortField}
                disabled={pending || isOpeningProject}
                onChange={(event) => setSortField(event.target.value as ProjectSortField)}
                className="h-10 min-w-36 text-sm"
              >
                <option value="updatedAt">{t('project.sortByUpdatedAt')}</option>
                <option value="createdAt">{t('project.sortByCreatedAt')}</option>
                <option value="name">{t('project.sortByName')}</option>
              </UiSelect>
              <UiSelect
                aria-label={t('project.sortDirection')}
                value={sortDirection}
                disabled={pending || isOpeningProject}
                onChange={(event) => setSortDirection(event.target.value as SortDirection)}
                className="h-10 min-w-24 text-sm"
              >
                <option value="desc">{t('project.sortDesc')}</option>
                <option value="asc">{t('project.sortAsc')}</option>
              </UiSelect>
            </div>
          </div>
        )}

        {openError && (
          <div role="alert" className="mb-4 flex flex-wrap items-center gap-3 rounded-lg border border-danger/25 bg-danger/5 p-3">
            <AlertTriangle className="h-4 w-4 shrink-0 text-danger" />
            <p className="min-w-0 flex-1 break-words text-sm text-text-dark">{t('project.openFailed', { name: openError.name })}</p>
            <UiButton size="sm" disabled={isOpeningProject} onClick={() => handleOpen(openError)}>{t('project.retryOpen')}</UiButton>
            <UiButton size="sm" variant="ghost" onClick={() => setOpenError(null)}>{t('common.close')}</UiButton>
          </div>
        )}

        {pending && projectActionError ? (
          <section role="alert" className="library-error">
            <AlertTriangle className="h-6 w-6" />
            {t('studio.projectsFailed')}
            <UiButton size="sm" onClick={() => location.reload()}>{t('studio.retry')}</UiButton>
          </section>
        ) : pending ? (
          <div className="project-grid" role="status" aria-label={t('common.loading')} aria-busy="true">
            {Array.from({ length: 8 }, (_, i) => <div key={i} className="project-skeleton" aria-hidden="true" />)}
          </div>
        ) : web && projects.length === 0 ? (
          <section className="library-empty">
            <Blocks className="h-6 w-6" />
            <h2>{t('project.noProjects')}</h2>
          </section>
        ) : projects.length === 0 ? (
          <section className="flex flex-1 flex-col items-center justify-center px-6 pb-16 text-center">
            <NodeFlowIllustration />
            <h2 className="mt-6 text-xl font-semibold leading-tight">{t('project.empty')}</h2>
            <p className="mt-2 max-w-md text-balance text-sm leading-normal text-text-muted">{t('project.emptyHint')}</p>
            <UiButton variant="primary" disabled={isOpeningProject} onClick={handleCreateProject} className="mt-6 gap-2">
              <Plus className="h-4 w-4" />{t('project.createFirst')}
            </UiButton>
          </section>
        ) : sortedProjects.length === 0 ? (
          <section className="library-empty flex flex-1 flex-col items-center justify-center pb-16 text-center">
            <Search className="mb-4 h-8 w-8 text-text-muted" />
            <h2 className="text-base font-semibold leading-tight">{t('project.noSearchResults')}</h2>
            {isDesktop() && <p className="mt-2 text-sm text-text-muted">{t('project.searchHint')}</p>}
            <UiButton className="mt-4" onClick={clearSearch}>{t('project.clearSearch')}</UiButton>
          </section>
        ) : (
          <div aria-busy={isOpeningProject} className="project-grid grid grid-cols-[repeat(auto-fill,minmax(min(100%,240px),1fr))] gap-x-4 gap-y-6">
            {sortedProjects.map((project) => (
              <ProjectCard
                key={project.id}
                project={project}
                disabled={isOpeningProject}
                onOpen={mode => handleOpen({ id: project.id, name: project.name, mode })}
                onRename={() => handleRenameClick(project.id, project.name)}
                onDelete={() => setDeleteTarget({ id: project.id, name: project.name })}
              />
            ))}
          </div>
        )}
      </div>

      {isOpeningProject && (
        <div className={`fixed ${UI_CONTENT_OVERLAY_INSET_CLASS} z-20 flex items-center justify-center bg-bg-dark/60`}>
          <div role="status" className="flex max-w-[calc(100%-32px)] items-center gap-3 rounded-lg border border-[var(--ui-border-soft)] bg-surface-dark px-6 py-4 text-sm text-text-dark shadow-[var(--ui-shadow-panel)]">
            <Loader2 className="h-4 w-4 shrink-0 motion-safe:animate-spin" />
            <span className="min-w-0 break-words">{t('project.opening')}</span>
          </div>
        </div>
      )}

      <RenameDialog
        isOpen={showRenameDialog}
        title={editingProjectId ? t('project.renameTitle') : t('project.newProjectTitle')}
        defaultValue={editingProjectName}
        onClose={() => setShowRenameDialog(false)}
        onConfirm={handleConfirm}
      />

      <DeleteConfirmDialog
        isOpen={deleteTarget !== null}
        projectName={deleteTarget?.name ?? ''}
        onClose={() => setDeleteTarget(null)}
        onConfirm={handleConfirmDelete}
      />
    </div>
  );
}
