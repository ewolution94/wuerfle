import { defineConfig, type Plugin } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { readFile } from 'node:fs/promises';
// Plain ESM modules shared with the production server.
// @ts-expect-error untyped server module
import { createCensus } from './vendor/ewo/server/census.mjs';
// @ts-expect-error untyped server module
import { createApi } from './server/api.mjs';
// @ts-expect-error untyped server module
import { createRooms } from './server/rooms.mjs';

// The real game server inside Vite's (dev and preview), so `npm run dev` is the whole app on one
// port: the same API and Census forwarder as server/server.mjs. Rooms live in this process: a
// restart of the dev server ends the local games.
function server(): Plugin {
  const census = createCensus({ site: 'wuerfle' });
  const games = createRooms();
  const api = createApi({ games });
  const ticker = setInterval(() => games.tick(), 5000);
  ticker.unref();

  const middleware = async (req: any, res: any, next: (error?: unknown) => void) => {
    try {
      if (await census(req, res)) return;
      if (await api.handle(req, res)) return;
      next();
    } catch (error) {
      next(error);
    }
  };
  return {
    name: 'wuerfle-server',
    configureServer: (s) => void s.middlewares.use(middleware),
    configurePreviewServer: (s) => void s.middlewares.use(middleware),
  };
}

// public/boot.js runs before the first paint (the language, the splash). As a file it would put a network
// round trip in front of the first pixel, which an installed app shows as a white screen, so the build
// writes it into the page (Fundus's pattern). The server allows it by its hash (server/server.mjs).
function inlineBoot(): Plugin {
  return {
    name: 'wuerfle-inline-boot',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      async handler(html) {
        const tag = '<script src="/boot.js"></script>';
        if (!html.includes(tag)) throw new Error('index.html no longer loads /boot.js the same way');
        const code = await readFile('public/boot.js', 'utf8');
        if (/<\/script/i.test(code)) throw new Error('boot.js holds a </script and cannot be inlined');
        return html.replace(tag, () => `<script>\n${code.trimEnd()}\n    </script>`);
      },
    },
  };
}

// The dice are a file of their own, fetched after the first screen, so the page doesn't name it, and the
// service worker keeps what the page names (public/sw.js): after a first visit a game alone had no dice
// offline. The page names it here; nothing loads it early.
function nameDice(): Plugin {
  return {
    name: 'wuerfle-name-dice',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(html, { bundle }) {
        const file = Object.values(bundle ?? {}).find((c) => c.type === 'chunk' && c.name === 'dice')?.fileName;
        if (!file) throw new Error('no chunk named dice: the service worker would miss it');
        return html.replace('</head>', `  <meta name="offline-file" content="/${file}" />\n  </head>`);
      },
    },
  };
}

export default defineConfig({
  plugins: [svelte(), server(), inlineBoot(), nameDice()],
  // Local previews only; the NAS port is in development/.claude/skills/portainer/ports.json.
  server: { port: 6610, strictPort: true },
  preview: { port: 6611, strictPort: true },
  build: {
    target: 'es2022',
    cssTarget: ['chrome123', 'safari17.5', 'firefox120'],
    // The dice's chunk is three.js and cannon-es (about 165 KB compressed), loaded after the first screen.
    chunkSizeWarningLimit: 700,
  },
});
