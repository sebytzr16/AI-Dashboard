import { defineConfig } from 'vitest/config';

// Vite strips a leading shebang with /^#!.*/, which stops before the \r of a
// CRLF line. On Windows (where a checkout may keep CRLF) that leaves a stray
// shebang fragment that V8 rejects when the harness imports the repo scripts
// under scripts/. Blank the hashbang in a pre-transform so both LF and CRLF
// files parse the same way.
export default defineConfig({
  plugins: [
    {
      name: 'aidash-strip-hashbang',
      enforce: 'pre',
      transform(code) {
        if (!code.startsWith('#!')) return null;
        return code.replace(/^#![^\r\n]*/, (match) => ' '.repeat(match.length));
      },
    },
  ],
});
