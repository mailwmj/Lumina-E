import { useEffect, useState } from 'react';

type NodeProgressOverlayProps = { progress: number } | { startedAt: number | null; label: string };

function ElapsedTime({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  return <span role="timer">{String(Math.floor(seconds / 60)).padStart(2, '0')}:{String(seconds % 60).padStart(2, '0')}</span>;
}

export function NodeProgressOverlay(props: NodeProgressOverlayProps) {
  if ('startedAt' in props) {
    return (
      <div className="generation-field">
        <div>
          <span>{props.label}</span>
          {props.startedAt !== null && <ElapsedTime startedAt={props.startedAt} />}
        </div>
      </div>
    );
  }
  const { progress } = props;
  return (
    <div className="pointer-events-none absolute inset-0 overflow-hidden">
      <div
        className="absolute left-0 top-0 h-full border-r border-accent/60 bg-gradient-to-r from-accent/5 to-accent/20 transition-[width] duration-100 ease-linear"
        style={{ width: `${progress * 100}%` }}
      />
    </div>
  );
}
