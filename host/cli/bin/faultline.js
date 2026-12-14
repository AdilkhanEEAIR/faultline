#!/usr/bin/env node
// Launcher kept outside dist/ so that the bin link exists before the first build.
import('../dist/main.js').catch((err) => {
  if (err && err.code === 'ERR_MODULE_NOT_FOUND') {
    console.error('faultline: not built yet. Run `npm install && npm run build` in the repository root.');
  } else {
    console.error(err);
  }
  process.exit(2);
});
