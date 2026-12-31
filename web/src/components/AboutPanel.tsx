import { useState } from 'react';
import { REPO_URL } from '../config';

// About / not-legal-advice / what's logged (public demo, deploy/vm). Wording approved by the owner
// 2026-12-31 (HOSTING_SPEC D4); change it only with their OK. The acknowledgement modal stays the
// binding notice; this
// panel adds context and does not repeat its warnings.
export default function AboutPanel() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="btn about-btn" onClick={() => setOpen(true)} aria-haspopup="dialog">About</button>
      {open && (
        <div className="modal-backdrop" onClick={() => setOpen(false)}>
          <div className="modal about" role="dialog" aria-modal="true" aria-labelledby="about-title"
            onClick={(e) => e.stopPropagation()}>
            <h2 id="about-title">About OreScout</h2>
            <p>
              OreScout answers one question for eight western states: <em>can I legally pan for gold
              or prospect here?</em> Click anywhere on the map for a verdict built from federal and
              state land-management data plus a live check of BLM mining-claim records.
            </p>
            <p>
              This is a <strong>portfolio demonstration</strong>, not a commercial service and not
              legal advice. Land status, claims and rules change; always confirm with the managing
              agency before you collect.
            </p>
            <h3>What this demo does with your data</h3>
            <ul>
              <li>OreScout does not require an account or save personal map locations in this
                demonstration.</li>
              <li>Search and assessment requests may be temporarily cached to improve performance.</li>
              <li>Infrastructure providers may process technical request information for security and
                reliability.</li>
              <li>Your browser remembers that you accepted the notice (local storage, on your device only).</li>
              <li>Place searches are sent to Geoapify. Map clicks are checked against BLM&apos;s public
                claim records. Map imagery is loaded from its providers (see the map attribution).</li>
            </ul>
            <p>
              Source code and design notes: <a href={REPO_URL} target="_blank" rel="noreferrer">{REPO_URL.replace('https://', '')}</a>
            </p>
            <button className="btn primary" onClick={() => setOpen(false)}>Close</button>
          </div>
        </div>
      )}
    </>
  );
}
