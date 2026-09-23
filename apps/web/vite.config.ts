import { resolve } from 'path';
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  // Where the built app will be served from. Root by default; set
  // SETTLX_BASE to a path SEGMENT -- `SETTLX_BASE=app` -- when it lives under
  // one, and the leading and trailing slashes are added here.
  //
  // Deliberately not a full path and deliberately not the --base flag: Git
  // Bash rewrites any leading-slash value, argument or env var alike, so
  // `/app/` silently became `/Git/app/` and the built page 404'd on every
  // asset. A bare segment has nothing for it to rewrite.
  base: process.env.SETTLX_BASE ? `/${process.env.SETTLX_BASE.replace(/^\/|\/$/g, '')}/` : '/',
  // `@settlx/shared` and `@securex/core` are workspace links whose dist is
  // CommonJS. Vite skips pre-bundling for linked packages and serves them raw,
  // so the browser receives `exports.foo = ...` and dies with "exports is not
  // defined" — but only on the screens that import them, and only in dev,
  // because the production build runs them through Rollup's CJS plugin.
  //
  // That combination is why this went unnoticed: `pnpm build` passes, and the
  // key vault is the one screen that reaches this code.
  optimizeDeps: {
    include: ['@settlx/shared', '@securex/core'],
  },
  build: {
    commonjsOptions: {
      // The linked packages live outside this app's root, which the CJS plugin
      // otherwise leaves alone.
      include: [/packages[\\/]shared/, /packages[\\/]core/, /node_modules/],
    },
    rollupOptions: {
      // Two entries. `index.html` is the app, behind a deal-engine session;
      // `securex.html` is the settlement screen alone, which needs only the
      // chain and can therefore be served while the backend is not running.
      input: {
        main: resolve(__dirname, 'index.html'),
        securex: resolve(__dirname, 'securex.html'),
      },
    },
  },
  plugins: [react()],
})
