import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readdirSync } from 'node:fs'
const root = dirname(fileURLToPath(import.meta.url)); const flavor = process.argv[2] ?? 'baseline'
if (!['baseline','candidate'].includes(flavor)) throw Error('unknown fixture flavor')
const pnpm=resolve(root,'node_modules/.pnpm'); const vite = await import(resolve(pnpm, readdirSync(pnpm).find(x=>x.startsWith('vite@')), 'node_modules/vite/dist/node/index.js'))
await vite.build({root,configFile:false, publicDir:false,cacheDir:resolve(root, '.vite'), resolve:{alias:[{find:'@fixture-src', replacement:resolve(root,flavor,'src/client')},{find:'@deepseek-ai/dsh-client-ui-primitives', replacement:resolve(root,'primitives.tsx')}]}, oxc:{jsx:{runtime:'automatic'}}, build:{outDir:resolve(root,'out-'+flavor),emptyOutDir:false,minify:false,reportCompressedSize:false,chunkSizeWarningLimit:10000}})
