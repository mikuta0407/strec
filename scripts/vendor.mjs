// node_modules からブラウザで使うライブラリを src/lib にコピーする
import { copyFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const root = dirname(require.resolve('mux.js/package.json'));
const dest = new URL('../src/lib/vendor/', import.meta.url);
mkdirSync(dest, { recursive: true });
copyFileSync(join(root, 'dist', 'mux.min.js'), new URL('mux.min.js', dest));
copyFileSync(join(root, 'LICENSE'), new URL('mux.js.LICENSE', dest));
console.log('vendored mux.js');
