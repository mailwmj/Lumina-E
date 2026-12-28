import type { ReactNode } from 'react';

export function SettingsPageSection({ title, children }: { title: string | null; children: ReactNode }) {
  return (
    <section className="border-b border-[var(--ui-border-soft)] py-6 last:border-b-0">
      {title && <h3 className="mb-4 text-[15px] font-semibold tracking-tight text-text-dark">{title}</h3>}
      <div className="space-y-4">{children}</div>
    </section>
  );
}
