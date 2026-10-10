import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

let loaded;

/** Bundle the real TS module graph, not an isolated string with missing imports. */
export function loadProductionApi() {
  loaded ??= (async () => {
    const compiled = await build({
      entryPoints: [fileURLToPath(new URL('../src/api.ts', import.meta.url))],
      bundle: true,
      write: false,
      platform: 'browser',
      format: 'esm',
    });
    const source = compiled.outputFiles[0].text;
    return import(`data:text/javascript;base64,${globalThis.Buffer.from(source).toString('base64')}`);
  })();
  return loaded;
}
