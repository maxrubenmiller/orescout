import { useState } from 'react';
import { useUI } from '../store';

// One-line first-action prompt for new visitors (public demo, recruiter-facing). Disappears for good
// (this page load) after the first map click; deliberately no tutorial.
export default function FirstClickHint() {
  const selected = useUI((s) => s.selectedPoint);
  const [done, setDone] = useState(false);
  // Adjust state while rendering (React's pattern for deriving from props/store), not in an effect.
  if (selected && !done) setDone(true);
  if (done || selected) return null;
  return <div className="first-click-hint" role="note">Click the map to check land status.</div>;
}
