import { useQuery } from '@tanstack/react-query';
import { api } from '../api';
import { RELEASE_ID } from '../config';

// Public demo (deploy/vm): when the server has moved to a new data release, a tab opened on the old
// one would mix old map tiles with new verdicts. Detect it and ask for a reload. Only active in
// builds that carry a release id; polls quietly every 10 minutes and on focus.
export default function ReleaseBanner() {
  const { data } = useQuery({
    queryKey: ['release-check'],
    queryFn: api.meta,
    enabled: RELEASE_ID !== '',
    refetchInterval: 10 * 60 * 1000,
    refetchOnWindowFocus: true,
    staleTime: 60 * 1000,
  });
  const serverRelease = data?.releaseId ?? null;
  if (!RELEASE_ID || !serverRelease || serverRelease === RELEASE_ID) return null;
  return (
    <div className="release-banner" role="status">
      OreScout has been updated. <button className="btn primary" onClick={() => window.location.reload()}>Reload</button>
    </div>
  );
}
