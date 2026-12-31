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

// VITE_APP_REVISION (deploy/vm) stamps the app commit into the page so an operator can check which
// frontend build is live (rollback verification). Not shown to visitors.
function revision(rev: string | undefined): Plugin {
  return {
    name: 'orescout-revision',
    transformIndexHtml: (html) => rev
      ? html.replace('<head>', `<head>\n    <meta name="orescout-revision" content="${rev.replace(/[^0-9a-zA-Z._-]/g, '')}" />`)
      : html,
  }
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_')
  return {
  plugins: [react(), noindex(env.VITE_NOINDEX === 'true'), revision(env.VITE_APP_REVISION)],
  // The prospectivity per-commodity strings live in the repo-root config/ (shared with the ETL).
  // Let the dev server read exactly that folder plus web/ itself — not the whole repo, which
  // holds appsettings, scripts and other files the browser has no business fetching.
  server: { fs: { allow: ['.', '../config'] } },
  }
})
