import { OPTIONAL_NAMES, type TileStatusState } from '../map/tileStatus';

// The overlay coverage indicator (state from map/tileStatus.ts). Replaces the old dismissible
// "zoom or pan to retry" banner.

function list(names: string[]): string {
  const n = names.map((s) => OPTIONAL_NAMES[s] ?? s);
  return n.length <= 1 ? n.join('') : `${n.slice(0, -1).join(', ')} and ${n[n.length - 1]}`;
}

export default function TileStatus({ state, onRetry }: { state: TileStatusState; onRetry: () => void }) {
  if (state.kind === 'hidden') return null;
  const alert = state.kind === 'incomplete';
  return (
    <div className={`tile-status${alert ? ' alert' : ''}`} role="status" aria-live="polite" data-state={state.kind}>
      {state.kind === 'loading' && 'Loading land status…'}
      {state.kind === 'retrying' && "Some land status didn't load. Retrying…"}
      {state.kind === 'incomplete' && 'Land status incomplete. Unshaded areas may be missing restrictions.'}
      {state.kind === 'optional' && `Some ${list(state.sources)} data didn't load.`}
      {(state.kind === 'incomplete' || state.kind === 'optional') && (
        <button className="btn" onClick={onRetry} disabled={!state.canRetry}>Retry</button>
      )}
    </div>
  );
}
