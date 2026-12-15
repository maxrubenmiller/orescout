// Sidebar icon for the layers-panel toggle: a window with its left column marked off, plus a
// chevron that points the way the panel will move. Open → chevron points left ("close panel");
// closed → chevron points right ("open panel"). Drawn inline so no icon library is needed.
export default function PanelToggleIcon({ open }: { open: boolean }) {
  return (
    <svg
      width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
    >
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M9 4v16" />
      {open ? <path d="M16 10l-2 2l2 2" /> : <path d="M14 10l2 2l-2 2" />}
    </svg>
  );
}
