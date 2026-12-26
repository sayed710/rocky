import { readFile } from 'node:fs/promises';
import { fileURLToPath, URL } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import { resolveBuildRevision } from './src/app/source-metadata.js';

/**
 * The names of openings, the table the server names them from, as a file of its own: it is big, and only
 * the pages that name many games at once ask for it (ADR-0195).
 */
function openingNames(): Plugin {
  const source = fileURLToPath(new URL('../ai-features/src/opening-lines.ts', import.meta.url));
  const FILE = 'opening-names.txt';
  const table = async (): Promise<string> => {
    const rows = /`([^`]*)`;\s*$/.exec(await readFile(source, 'utf8'))?.[1];
    if (!rows) throw new Error('opening-lines.ts no longer ends with its table');
    return rows;
  };
  return {
    name: 'opening-names',
    async generateBundle() {
      this.emitFile({ type: 'asset', fileName: FILE, source: await table() });
    },
    configureServer(server) {
      server.middlewares.use(`/${FILE}`, (_request, response, next) => {
        table().then((rows) => response.setHeader('content-type', 'text/plain; charset=utf-8').end(rows), next);
      });
    },
  };
}

// Static SPA build. When running e2e tests with GAMBIT_E2E_BACKEND=1, the
// vite preview server proxies /v1 (REST), /e2e (harness bridge), and /ws
// (WebSocket) to the e2e harness backend. This lets the frontend talk to
// real backends without CORS configuration.
export default defineConfig({
  plugins: [openingNames()],
  // Source disclosure build contract (ADR-0153). `VITE_GIT_SHA` is read here, once, from the build
  // environment — never from `.env` files and never at run time. Unset or empty embeds `null`, which
  // the /about page reports as an unavailable revision; anything other than a full commit SHA fails
  // the build. Only this one validated value reaches the bundle: no `import.meta.env` lookup exists,
  // so other `VITE_*` variables in the environment are not embedded through it.
  define: {
    __ROOKZEN_SOURCE_REVISION__: JSON.stringify(resolveBuildRevision(process.env)),
  },
  resolve: {
    alias: {
      '@chess-platform/core': fileURLToPath(new URL('../chess-core/src/index.ts', import.meta.url)),
      // The browser needs only the shared bot identity and clock speed classification helpers.
      // The package emits CommonJS, so point Vite at its browser-safe TypeScript source.
      '@chess-platform/game': fileURLToPath(new URL('../game/src/client.ts', import.meta.url)),
      // The clock-interpolation helpers are authored once, in the gateway, and shared with the
      // browser (ADR-0103). That package emits CommonJS, and Vite only applies its CommonJS
      // interop inside `node_modules` — so bundling the compiled `dist/latency.js` fails with
      // "estimateSkewMs is not exported". Pointing at the TypeScript source lets Vite compile it
      // as ordinary ESM. `tsc` still resolves the same import through the package `exports` map,
      // and both routes originate from this one file, so the arithmetic exists in one place only.
      '@chess-platform/realtime-gateway/latency': fileURLToPath(new URL('../realtime-gateway/src/latency.ts', import.meta.url)),
    },
  },
  build: {
    target: 'es2022',
    outDir: 'dist',
    sourcemap: true,
  },
  // The dev server needs the same proxy as `preview` below, for the same reason.
  // `resolveEndpoints` in src/app/config.ts derives the API origin from `location.origin`, so on
  // `vite dev` the app posts to http://localhost:5173/v1/auth/register — a path the dev server does
  // not serve. Registering answered 404, which reads as a broken backend rather than a missing
  // proxy. Defaults match `docker compose up` (API on 8080, gateway on 4175); override with
  // GAMBIT_DEV_API_URL / GAMBIT_DEV_WS_URL to point at a backend running elsewhere.
  server: {
    proxy: {
      '/v1': {
        target: process.env['GAMBIT_DEV_API_URL'] ?? 'http://127.0.0.1:8080',
        changeOrigin: true,
      },
      '/ws': {
        target: process.env['GAMBIT_DEV_WS_URL'] ?? 'ws://127.0.0.1:4175',
        ws: true,
        changeOrigin: true,
      },
    },
  },
  preview: {
    proxy: {
      // Proxy REST API requests to the e2e harness
      '/v1': {
        target: process.env['E2E_API_URL'] ?? 'http://127.0.0.1:4174',
        changeOrigin: true,
      },
      // Proxy harness bridge routes (POST /e2e/games) to the e2e harness
      '/e2e': {
        target: process.env['E2E_API_URL'] ?? 'http://127.0.0.1:4174',
        changeOrigin: true,
      },
      // Proxy WebSocket connections to the e2e harness gateway
      '/ws': {
        target: process.env['E2E_WS_URL'] ?? 'ws://127.0.0.1:4175',
        ws: true,
        changeOrigin: true,
      },
    },
  },
});
