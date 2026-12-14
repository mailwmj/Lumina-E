import { useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { UiButton, UiTextArea } from '@/components/ui';
import { Check, Copy, ImagePlus, Plus, X } from '@/components/ui/icons';
import { feedbackError, readDiagnostics, readScreenshots, submitFeedback, type FeedbackError } from './application/feedback';

const MAX_SCREENSHOTS = 3;

function CopyButton({ receipt }: { receipt?: string }) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<'ready' | 'copied' | 'copyFailed'>('ready');
  const copy = async () => {
    if (!navigator.clipboard?.writeText) {
      setStatus('copyFailed');
      return;
    }
    try {
      await navigator.clipboard.writeText(receipt ?? await readDiagnostics());
      setStatus('copied');
    } catch (reason) {
      if (!(reason instanceof DOMException) && typeof reason !== 'string') throw reason;
      setStatus('copyFailed');
    }
  };
  const label = status === 'ready' ? t(receipt ? 'feedback.copyId' : 'feedback.copy') : t(`feedback.${status}`);
  return (
    <UiButton type="button" size="sm" variant="ghost" onClick={() => void copy()} className="gap-1.5 px-2">
      {status === 'copied' ? <Check size={15} /> : <Copy size={15} />}
      <span aria-live="polite">{label}</span>
    </UiButton>
  );
}

export function FeedbackReceipt({ receipt, onDone }: { receipt: string; onDone: () => void }) {
  const { t } = useTranslation();
  return (
    <section className="flex min-h-full flex-col items-center justify-center pb-12 pt-8 text-center">
      <div className="mb-6 flex h-14 w-14 items-center justify-center rounded-full bg-accent text-accent-foreground ring-8 ring-accent/10">
        <Check size={30} strokeWidth={2.5} />
      </div>
      <h3 role="status" className="text-xl font-semibold tracking-tight">{t('feedback.sent')}</h3>
      <p className="mt-2 text-sm leading-6 text-text-muted">{t('feedback.thanks')}</p>
      <div className="mt-5 flex flex-wrap items-center justify-center gap-2 rounded-lg bg-[var(--ui-surface-field)] py-1 pl-3 pr-1 text-xs text-text-muted">
        {t('feedback.receipt')}
        <code className="select-text text-text-dark">{receipt}</code>
        <CopyButton receipt={receipt} />
      </div>
      <UiButton type="button" onClick={onDone} className="mt-8 min-w-28">{t('feedback.done')}</UiButton>
    </section>
  );
}

export function FeedbackSettings({ onDone }: { onDone: () => void }) {
  const { t } = useTranslation();
  const descriptionId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [message, setMessage] = useState('');
  const [screenshots, setScreenshots] = useState<string[]>([]);
  const [busy, setBusy] = useState<'reading' | 'sending' | null>(null);
  const [error, setError] = useState<FeedbackError>();
  const [receipt, setReceipt] = useState<string>();
  const [dragging, setDragging] = useState(false);

  const add = async (files: File[]) => {
    if (busy || !files.length) return;
    setBusy('reading');
    setError(undefined);
    try {
      const images = await readScreenshots(files, MAX_SCREENSHOTS - screenshots.length);
      setScreenshots((current) => [...current, ...images]);
    } catch (reason) {
      if (!(reason instanceof DOMException)) throw reason;
      setError('invalid_image');
    } finally {
      setBusy(null);
    }
  };

  const canSend = !!message.trim() && !busy;
  const send = async () => {
    if (!canSend) return;
    setBusy('sending');
    setError(undefined);
    try {
      const id = await submitFeedback({
        message: message.trim(),
        screenshots: screenshots.map((url) => url.slice(url.indexOf(',') + 1)),
      });
      setReceipt(id);
      setScreenshots([]);
      setMessage('');
    } catch (reason) {
      setError(feedbackError(reason));
    } finally {
      setBusy(null);
    }
  };

  if (receipt) return <FeedbackReceipt receipt={receipt} onDone={onDone} />;
  const hasImages = screenshots.length > 0;
  return (
    <section
      className="flex min-h-full flex-col gap-5 py-6"
      onKeyDown={(event) => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'v') event.stopPropagation();
      }}
      onPaste={(event) => {
        const { items, files: clipboardFiles } = event.clipboardData;
        const files = Array.from(clipboardFiles).filter((file) => file.type.startsWith('image/'));
        if (!files.length) {
          for (const item of Array.from(items)) {
            if (!item.type.startsWith('image/')) continue;
            const file = item.getAsFile();
            if (file) files.push(file);
          }
        }
        if (!files.length) return;
        event.preventDefault();
        event.stopPropagation();
        void add(files);
      }}
    >
      <div className="flex flex-1 flex-col gap-2.5">
        <label htmlFor={descriptionId} className="text-sm font-medium">{t('feedback.description')}</label>
        <div
          role="group"
          aria-label={t('feedback.description')}
          className={`ui-field flex flex-1 flex-col border transition-colors focus-within:border-[var(--ui-focus)] focus-within:ring-2 focus-within:ring-accent/15 ${dragging ? 'ring-2 ring-accent' : ''}`}
          onDragOver={(event) => {
            if (!event.dataTransfer.types.includes('Files')) return;
            event.preventDefault();
            setDragging(true);
          }}
          onDragLeave={(event) => {
            if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setDragging(false);
          }}
          onDrop={(event) => {
            if (!event.dataTransfer.files.length) return;
            event.preventDefault();
            event.stopPropagation();
            setDragging(false);
            void add(Array.from(event.dataTransfer.files));
          }}
        >
          <UiTextArea
            id={descriptionId}
            className="ui-scrollbar min-h-28 flex-1 border-0 !bg-transparent px-4 py-3 font-normal leading-6 focus-visible:!shadow-none"
            placeholder={t('feedback.placeholder')}
            maxLength={2000}
            value={message}
            disabled={busy === 'sending'}
            onChange={(event) => setMessage(event.target.value)}
          />
          <input
            ref={input}
            type="file"
            hidden
            multiple
            accept="image/png,image/jpeg,image/webp"
            onChange={(event) => {
              void add(Array.from(event.target.files ?? []));
              event.target.value = '';
            }}
          />
          <div className={`mx-4 mb-3 grid h-24 gap-3 ${hasImages ? 'grid-cols-3' : ''}`}>
            {screenshots.map((src, index) => (
              <figure key={index} className="relative min-h-0 overflow-hidden rounded-xl border border-[var(--ui-border-soft)] bg-[var(--ui-surface-field)]">
                <img src={src} alt={t('feedback.image', { number: index + 1 })} className="h-full w-full object-scale-down" />
                <button
                  type="button" disabled={!!busy}
                  className="absolute right-2 top-2 grid h-6 w-6 place-items-center rounded-full bg-black/65 text-white hover:bg-black/85"
                  aria-label={t('feedback.remove', { number: index + 1 })}
                  onClick={() => { setScreenshots(screenshots.filter((_, i) => i !== index)); setError(undefined); }}
                >
                  <X size={14} />
                </button>
              </figure>
            ))}
            {screenshots.length < MAX_SCREENSHOTS && (
              <button
                type="button" disabled={!!busy} aria-label={t('feedback.add')}
                className="flex flex-col items-center justify-center gap-1.5 rounded-xl border border-dashed border-[var(--ui-border-strong)] bg-[var(--ui-surface-field)] text-sm transition-colors hover:border-accent-ink hover:bg-[var(--ui-hover)]"
                onClick={() => input.current?.click()}
              >
                {hasImages ? <Plus size={20} /> : <ImagePlus size={24} className="text-text-muted" />}
                <span>{hasImages ? t('feedback.add') : t('feedback.drop')}</span>
                {!hasImages && <span className="text-xs text-text-muted">{t('feedback.hint')}</span>}
              </button>
            )}
          </div>
          <div className="flex items-center justify-between gap-3 px-4 pb-3 text-xs tabular-nums text-text-muted">
            <span>{hasImages && `${t('feedback.screenshots')} ${screenshots.length} / ${MAX_SCREENSHOTS}`}</span>
            <span>{message.length} / 2000</span>
          </div>
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-end gap-3 border-t border-[var(--ui-border-soft)] pt-5">
        {error && <p role="alert" className="mr-auto text-xs text-warning">{t(`feedback.error.${error}`)}</p>}
        {(error === 'delivery_failed' || error === 'rate_limited' || error === 'not_configured') && <CopyButton />}
        <UiButton type="button" variant="primary" disabled={!canSend} onClick={() => void send()}>
          {busy === 'sending' ? t('feedback.sending') : t('feedback.send')}
        </UiButton>
      </div>
    </section>
  );
}
