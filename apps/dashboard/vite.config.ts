import react from '@vitejs/plugin-react';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react(), {
    name: 'tablet-shell',
    apply: 'build',
    generateBundle(_options, bundle) {
      const worker = readFileSync(new URL('./src/tablet-sw.js', import.meta.url), 'utf8');
      const publicShell = ['/tablet-offline.html', '/manifest.webmanifest', '/icons/icon.svg',
        '/icons/icon-192.png', '/icons/icon-512.png'];
      const shell = [
        '/index.html', ...publicShell,
        ...Object.keys(bundle).filter((file) => file.startsWith('assets/')).sort().map((file) => `/${file}`),
      ];
      const hash = createHash('sha256').update(worker).update(JSON.stringify(shell));
      hash.update(readFileSync(new URL('./index.html', import.meta.url)));
      for (const path of publicShell) hash.update(readFileSync(new URL(`./public${path}`, import.meta.url)));
      const version = hash.digest('hex');
      this.emitFile({
        type: 'asset', fileName: 'tablet-sw.js',
        source: `const CACHE = 'aidash-tablet-${version}';\nconst SHELL = ${JSON.stringify(shell)};\n${worker}`,
      });
    },
  }],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: { '/api': { target: 'http://127.0.0.1:4317', ws: true } },
  },
});
