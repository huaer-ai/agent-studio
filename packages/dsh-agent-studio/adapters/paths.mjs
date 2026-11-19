// Shared path/name/dimension validators — leaf module with no imports from
// other adapters. Extracted from bound-provider.mjs to break the
// bound-provider ↔ local-provider import cycle.
import {requireThat} from '../store.mjs';

export function relativePath(value='', empty=true) {
  requireThat(typeof value==='string' && value.length<=4096 && !value.includes('\0') && !value.includes('\\') && !value.startsWith('/') &&
    (empty || value!=='') && (value==='' || value.split('/').every(part=>part && part!=='.' && part!=='..')),'path-outside-binding');
  requireThat(!value.split('/').includes('.agent-studio-binding.json'),'reserved-path');
  return value;
}
// One tree-row name for fs.rename/fs.createFile/fs.mkdir: single segment,
// no separators or control characters, no Windows reserved device names,
// never the binding ownership marker (the remote helper and the local
// provider both refuse it too — this is the central first gate).
// The client validates its own input; the server refuses without trusting it.
export function treeName(value) {
  requireThat(typeof value==='string' && value.length>=1 && value.length<=255 &&
    value!=='.' && value!=='..' && !/[\/\\\0]/.test(value) && !/[\x00-\x1f\x7f]/.test(value) &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(value),'invalid-name');
  requireThat(value.normalize('NFC')!=='.agent-studio-binding.json','reserved-path');
  // NFC-normalize to prevent visually confusable filenames (e.g. NFD é vs NFC
  // é creating two files that look identical in the file tree).
  return value.normalize('NFC');
}
export function dimensions(rows,cols) { requireThat([rows,cols].every(n=>Number.isSafeInteger(n) && n>=1 && n<=500),'invalid-dimensions'); }
