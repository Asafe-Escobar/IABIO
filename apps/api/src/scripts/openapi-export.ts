/** Writes apps/api/openapi.json (committed). Usage: pnpm --filter @crm/api openapi:export */
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { buildOpenApiDocument } from '../openapi.js';

const out = fileURLToPath(new URL('../../openapi.json', import.meta.url));
const doc = await buildOpenApiDocument();
await writeFile(out, `${JSON.stringify(doc, null, 2)}\n`);
process.stdout.write(`wrote ${out} (${Object.keys(doc.paths ?? {}).length} paths)\n`);
