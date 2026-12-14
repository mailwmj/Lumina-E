import { type ClipboardEvent, type RefObject, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { AgentThreadRecord } from '@/commands/agentThreads';
import { PromptInput } from '@/components/beui/agents/prompt-input';
import { cn } from '@/components/beui/lib/utils';
import { UiIconButton } from '@/components/ui';
import { AtSign, ImagePlus } from '@/components/ui/icons';
import { AGENT_MAX_DRAFT_REFS, type AgentDraftRef } from '@/features/agent/domain/types';
import type { AgentModelChoice } from '@/features/agent/stores/agentSettingsStore';
import { getAgentDraft, useAgentUiStore } from '@/features/agent/stores/agentUiStore';
import { addDraftFiles } from './agentDraftRefs';
import { DraftRefChips } from './AgentRefChips';
import { CanvasImagePicker } from './CanvasImagePicker';
import { ModelPickers } from './ModelPickers';

type PickerTarget = { start: number; end: number } | { replaceId: string };
const TOOL = 'size-8 rounded-lg border-0 bg-transparent';

export function AgentComposer({
  thread, busy, awaitingAnswer, reviewing, waitingForImages, sendDisabled, textAreaRef,
  onSend, onStop, onModelChange,
}: {
  thread: AgentThreadRecord;
  busy: boolean;
  awaitingAnswer: boolean;
  reviewing: boolean;
  waitingForImages: boolean;
  sendDisabled: boolean;
  textAreaRef: RefObject<HTMLTextAreaElement>;
  onSend: (text: string, refs: AgentDraftRef[]) => Promise<boolean>;
  onStop: () => void;
  onModelChange: (choice: AgentModelChoice) => void;
}) {
  const { t } = useTranslation();
  const draft = useAgentUiStore((state) => getAgentDraft(state, thread.id));
  const { setDraftText, addDraftRefs, removeDraftRef, moveDraftRef, replaceDraftRef, clearDraft } = useAgentUiStore.getState();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const replacing = useRef<string | null>(null);
  const [picker, setPicker] = useState<PickerTarget | null>(null);
  const reading = draft.fileStatus === 'reading';
  const composing = useRef(false);
  const caret = useRef<number | null>(null);
  const full = draft.refs.length >= AGENT_MAX_DRAFT_REFS;
  const limit = t('agent.composer.refLimit', { count: AGENT_MAX_DRAFT_REFS });
  const placeholder = t(awaitingAnswer ? 'agent.composer.answerPlaceholder'
    : reviewing ? 'agent.composer.reviewPlaceholder' : 'agent.composer.placeholder');

  useLayoutEffect(() => {
    if (caret.current === null) return;
    textAreaRef.current?.focus({ preventScroll: true });
    textAreaRef.current?.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  });

  const selection = () => {
    const field = textAreaRef.current!;
    return { start: field.selectionStart, end: field.selectionEnd };
  };

  const mention = (index: number, range: { start: number; end: number }) => {
    const marker = t('agent.composer.mention', { index: index + 1 });
    const text = draft.text.slice(0, range.start) + marker + draft.text.slice(range.end);
    caret.current = range.start + marker.length;
    setDraftText(thread.id, text);
    setPicker(null);
  };

  const triggerPicker = (field: HTMLTextAreaElement) => {
    const end = field.selectionStart;
    if (composing.current || end !== field.selectionEnd || full) return;
    if (/[@＠]/.test(field.value.charAt(end - 1))) setPicker({ start: end - 1, end });
  };

  const openFiles = (replaceId: string | null) => {
    const input = fileInputRef.current!;
    replacing.current = replaceId;
    input.multiple = !replaceId;
    setPicker(null);
    input.click();
  };

  const addFiles = (files: File[], replaceId: string | null) =>
    addDraftFiles(thread.id, files, replaceId, t('agent.composer.pastedImage'));

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...event.clipboardData.files].filter((file) => file.type.startsWith('image/'));
    if (!files.length) return;
    event.preventDefault();
    void addFiles(files, null);
  };

  return (
    <div className="shrink-0 px-3 pb-3 pt-1">
      <div className="relative">
        {picker && (
          <div onBlur={(event) => {
            if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setPicker(null);
          }}>
            <CanvasImagePicker
              excludedNodeIds={new Set(draft.refs.flatMap((ref) => ref.nodeId ?? []))}
              onDismiss={() => {
                setPicker(null);
                textAreaRef.current?.focus();
              }}
              onPick={(ref) => {
                if ('replaceId' in picker) {
                  replaceDraftRef(thread.id, picker.replaceId, ref);
                  setPicker(null);
                  textAreaRef.current?.focus();
                  return;
                }
                if (full) return;
                addDraftRefs(thread.id, [ref]);
                mention(draft.refs.length, picker);
              }}
              onUpload={'replaceId' in picker ? () => openFiles(picker.replaceId) : undefined}
            />
          </div>
        )}
        <PromptInput
          className={cn(
            'rounded-[var(--ui-radius-panel)] border-[var(--ui-border-strong)] bg-[var(--ui-surface-field)] shadow-sm',
            'focus-within:border-[var(--ui-focus)] focus-within:ring-2 focus-within:ring-accent/15',
            '[&_textarea]:border-0 [&_textarea]:shadow-none [&_textarea]:my-1 [&_textarea]:pt-0 [&_textarea]:placeholder:text-text-muted',
            '[&_button[type=submit]]:shrink-0 [&_button[type=submit]]:bg-accent [&_button[type=submit]]:text-accent-foreground',
            '[&_button[type=submit]:disabled]:bg-muted [&_button[type=submit]:disabled]:text-text-muted',
          )}
          textAreaRef={textAreaRef}
          placeholder={placeholder}
          labels={{
            send: t(reviewing ? 'agent.composer.sendReview' : 'agent.composer.send'),
            stop: t(waitingForImages ? 'agent.composer.stopWaiting' : 'agent.composer.stop'),
          }}
          aria-label={placeholder}
          value={draft.text}
          onCompositionStart={() => { composing.current = true; }}
          onCompositionEnd={(event) => {
            composing.current = false;
            triggerPicker(event.currentTarget);
          }}
          onValueChange={(text) => {
            setDraftText(thread.id, text);
            triggerPicker(textAreaRef.current!);
          }}
          loading={busy}
          submitDisabled={sendDisabled || reading}
          onSubmit={async (text) => {
            if (!await onSend(text, draft.refs)) return;
            // A newer draft may already exist while an upload was being imported.
            if (getAgentDraft(useAgentUiStore.getState(), thread.id) === draft) clearDraft(thread.id);
          }}
          onStop={onStop}
          onPaste={handlePaste}
          attachments={<>
            {draft.refs.length > 0 && (
              <DraftRefChips
                refs={draft.refs}
                onRemove={(id) => removeDraftRef(thread.id, id)}
                onMove={(id, direction) => moveDraftRef(thread.id, id, direction)}
                onMention={(index) => mention(index, selection())}
                onReplace={(replaceId) => setPicker({ replaceId })}
              />
            )}
            {full && <p role="status" className="px-1 text-xs text-text-muted">{limit}</p>}
            {draft.fileStatus === 'failed' && <p role="alert" className="px-1 text-xs text-danger">{t('agent.composer.readFailed')}</p>}
          </>}
          leadingAction={<>
            <UiIconButton
              className={TOOL} disabled={full || reading}
              label={t('agent.composer.upload')} tooltip={full ? limit : t('agent.composer.upload')}
              onClick={() => openFiles(null)}
            >
              <ImagePlus className="size-[18px]" />
            </UiIconButton>
            <UiIconButton
              className={TOOL} disabled={full}
              label={t('agent.composer.pickFromCanvas')} tooltip={full ? limit : t('agent.composer.pickFromCanvas')}
              onClick={() => setPicker(selection())}
            >
              <AtSign className="size-[18px]" />
            </UiIconButton>
            <span aria-hidden className="mx-0.5 h-4 w-px shrink-0 bg-border" />
            <ModelPickers thread={thread} disabled={busy} onChange={onModelChange} />
          </>}
          minRows={2}
          maxRows={6}
        />
      </div>
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        hidden
        onChange={(event) => {
          if (event.target.files?.length) void addFiles([...event.target.files], replacing.current);
          event.target.value = '';
        }}
      />
    </div>
  );
}
