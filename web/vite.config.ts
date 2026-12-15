import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  // The prospectivity per-commodity strings live in the repo-root config/ (shared with the ETL).
  // Let the dev server read exactly that folder plus web/ itself — not the whole repo, which
  // holds appsettings, scripts and other files the browser has no business fetching.
  server: { fs: { allow: ['.', '../config'] } },
})
