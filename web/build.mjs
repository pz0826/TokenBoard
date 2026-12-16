import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const outDir = path.join(root, 'dist-web');

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(path.join(outDir, 'assets'), { recursive: true });

const res = await esbuild.build({
  entryPoints: [path.join(__dirname, 'src', 'main.tsx')],
  bundle: true,
  minify: true,
  sourcemap: false,
  format: 'esm',
  target: ['es2022'],
  jsx: 'automatic',
  outdir: path.join(outDir, 'assets'),
  entryNames: 'app-[hash]',
  metafile: true,
  define: {
    'process.env.NODE_ENV': '"production"',
  },
});

const outputs = Object.keys(res.metafile.outputs).map((p) => path.basename(p));
const jsFile = outputs.find((f) => f.endsWith('.js'));
const cssFile = outputs.find((f) => f.endsWith('.css'));

const html = `<!doctype html>
<html lang="en" class="dark">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>TokenBoard — Local AI Usage & Cost Analytics</title>
    ${cssFile ? `<link rel="stylesheet" href="/assets/${cssFile}" />` : ''}
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/assets/${jsFile}"></script>
  </body>
</html>
`;

fs.writeFileSync(path.join(outDir, 'index.html'), html, 'utf8');
console.log(`Built TokenBoard UI -> dist-web/ (${jsFile}${cssFile ? ', ' + cssFile : ''})`);
