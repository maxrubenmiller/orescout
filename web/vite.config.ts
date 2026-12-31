import { defineConfig, loadEnv, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
// Public demo build (deploy/vm): VITE_NOINDEX=true adds <meta name="robots" content="noindex">.
// The gateway also sends X-Robots-Tag; neither is access control.
function noindex(enabled: boolean): Plugin {
  return {
    name: 'orescout-noindex',
    transformIndexHtml: (html) => enabled
      ? html.replace('<head>', '<head>\n    <meta name="robots" content="noindex, nofollow" />')
      : html,
  }
}

export default defineConfig(({ mode }) => ({
  plugins: [react(), noindex(loadEnv(mode, process.cwd(), 'VITE_').VITE_NOINDEX === 'true')],
  // The prospectivity per-commodity strings live in the repo-root config/ (shared with the ETL).
  // Let the dev server read exactly that folder plus web/ itself — not the whole repo, which
  // holds appsettings, scripts and other files the browser has no business fetching.
  server: { fs: { allow: ['.', '../config'] } },
}))
