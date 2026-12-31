// Deployment only. The launcher, bundles, plugins and profile must resolve one SDK tree (#104, #141).
import { accessSync, constants, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync,
  realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const json = path => JSON.parse(readFileSync(path, 'utf8'));
const manifest = dir => json(join(dir, 'package.json'));
const stat = path => lstatSync(path, { throwIfNoEntry: false });
const checkout = fileURLToPath(new URL('../../../', import.meta.url));
const links = ['@deepseek-ai', 'ws', 'yaml'];

function parsePatchEntries(raw, sdkRoot) {
  const tryBase = base => {
    try {
      const req = createRequire(join(base, 'package.json'));
      // Prefer DSH's own parseEntryYaml (handles !!js custom YAML tags used by dsh-config-editor).
      try {
        const inc = req('@deepseek-ai/cordis-plugin-include');
        if (typeof inc?.parseEntryYaml === 'function') {
          const rows = inc.parseEntryYaml(raw);
          if (Array.isArray(rows)) return rows;
        }
      } catch { /* fall through to plain yaml */ }
      const mod = req('yaml');
      if (typeof mod?.parse === 'function') {
        const rows = mod.parse(raw);
        if (Array.isArray(rows)) return rows;
      }
    } catch { /* fall through */ }
    return undefined;
  };
  const fromSdk = sdkRoot ? tryBase(sdkRoot) : undefined;
  if (Array.isArray(fromSdk)) return fromSdk;
  const fromCheckout = tryBase(join(checkout, '.deps/lib/node_modules/@deepseek-ai/dsh'));
  if (Array.isArray(fromCheckout)) return fromCheckout;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function mergePatchOverlay(existing, managedTop, managedInsert, { documentsDirectory } = {}) {
  if (!Array.isArray(existing) || existing.length === 0) return [...managedTop, { insert: managedInsert }];
  const managedTopIds = new Set(['connection', 'ui-cua', 'cua-runtime']);
  if (documentsDirectory !== undefined) managedTopIds.add('workspace-controller');
  const managedInsertIds = new Set(['agent-studio', 'better-sidebar', 'auxiliary-model-studio-triage']);

  const existingInsertsById = new Map();
  const extraInserts = [];
  const preservedOverrides = [];
  for (const row of existing) {
    if (!row || typeof row !== 'object') continue;
    if (Array.isArray(row.insert)) {
      for (const item of row.insert) {
        if (!item || typeof item !== 'object') continue;
        if (managedInsertIds.has(item.id)) existingInsertsById.set(item.id, item);
        else extraInserts.push(item);
      }
      continue;
    }
    if (managedTopIds.has(row.id)) continue;
    preservedOverrides.push(row);
  }
  const mergedInsert = managedInsert.map(item => {
    if (item.id === 'agent-studio') return item;
    const prev = existingInsertsById.get(item.id);
    if (prev?.config && typeof prev.config === 'object' && Object.keys(prev.config).length > 0) {
      return { ...item, config: prev.config };
    }
    return item;
  });
  return [...managedTop, { insert: [...mergedInsert, ...extraInserts] }, ...preservedOverrides];
}

function checkPackage(dir, expected, pin) {
  const pkg = manifest(dir);
  if (!pin || pkg.name !== expected || pkg.version !== pin) {
    throw new Error(`Expected ${expected}@${pin}, found ${pkg.name}@${pkg.version} in ${dir}`);
  }
}

// Different releases ship different session and authentication packages. Check mandatory
// entries in this scope, plus any installed extras; optional platform packages may be absent.
function checkScope(repo, tree, modules, version, required) {
  const { packages } = json(join(repo, 'scripts/ci/locks', tree, 'package-lock.json'));
  const prefix = (tree === 'sdk' ? 'node_modules/@deepseek-ai/dsh/' : '') + 'node_modules/@deepseek-ai/';
  const scope = join(modules, '@deepseek-ai');
  const names = new Set([...required, ...readdirSync(scope).filter(dep => dep.startsWith('dsh-'))]);
  for (const [path, pkg] of Object.entries(packages)) {
    if (pkg.optional || !path.startsWith(prefix + 'dsh-')) continue;
    const name = path.slice(prefix.length);
    if (!name.includes('/')) names.add(name);
  }
  for (const name of names) checkPackage(join(scope, name), `@deepseek-ai/${name}`, version);
}

export function checkedSdk(path, expected, repo = checkout) {
  const root = realpathSync(path);
  checkPackage(root, '@deepseek-ai/dsh', expected);
  if (!stat(join(root, 'lib/bin.js'))?.isFile()) throw new Error(`Missing dsh launcher in ${root}`);
  checkScope(repo, 'sdk', join(root, 'node_modules'), expected, ['dsh-base', 'dsh-web-app', 'dsh-api-workspace-files']);
  for (const dep of links) {
    if (!existsSync(join(root, 'node_modules', dep))) throw new Error(`SDK dependency missing: ${dep}`);
  }
  return root;
}

export function installProfile({ repo, home, dshHome = join(home, '.dsh'), name = 'agent-studio', sdk, documentsDirectory, checkOnly = false }) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name)) throw new Error('Invalid DSH_PROFILE_NAME');
  if (!isAbsolute(dshHome)) throw new Error('DSH_HOME must be absolute');
  if (documentsDirectory !== undefined && !isAbsolute(documentsDirectory)) throw new Error('AGENT_STUDIO_DOCUMENTS_DIR must be absolute');
  const lock = json(join(repo, 'scripts/ci/deps.lock.json'));
  const version = lock.sdk.version;
  const root = checkedSdk(sdk ?? join(repo, '.deps/lib/node_modules/@deepseek-ai/dsh'), version, repo);
  const modules = join(repo, '.deps/ssh/node_modules');
  checkScope(repo, 'ssh', modules, version, ['dsh-sandbox-ssh']);
  const config = { root: resolve(home, '.agent-studio/state'), modules, daemonDistDir: join(repo, 'daemon/dist') };
  const insert = [{ id: 'agent-studio', name: './studio/plugin.mjs', config }];
  const sidebar = join(repo, '.deps/sidebar/node_modules/dsh-better-sidebar');
  if (existsSync(join(sidebar, 'lib/index.js'))) {
    checkPackage(sidebar, lock.sidebar.package, lock.sidebar.version);
    checkScope(repo, 'sidebar', join(repo, '.deps/sidebar/node_modules'), version, ['dsh-client-ui-slots']);
    insert.push({ id: 'better-sidebar', name: join(sidebar, 'lib/index.js'), config: {} });
  }
  if (existsSync(join(root, 'node_modules/@deepseek-ai/dsh-auxiliary-model/lib/slot.js'))) {
    insert.push({ id: 'auxiliary-model-studio-triage', name: '@deepseek-ai/dsh-auxiliary-model/slot', config: {} });
  }
  const managedTop = [{ id: 'connection', inject: ['webStartup', 'webServer'] }];
  // #105: opt in explicitly. Never infer a central project from a remote path.
  if (documentsDirectory !== undefined) managedTop.push({ id: 'workspace-controller', config: { documentsDirectory } });
  // #191 (I3): disable central desktop Computer Use in Agent Studio host profile.
  managedTop.push({ id: 'ui-cua', disabled: true }, { id: 'cua-runtime', disabled: true });

  const profiles = resolve(dshHome, 'profiles'), dir = join(profiles, name);
  const deps = join(dir, 'node_modules'), studio = join(dir, 'studio'), bin = join(dir, 'bin');
  const source = join(repo, 'packages/dsh-agent-studio');
  if (realpathSync(source) !== source) throw new Error(`Refusing redirected plugin source: ${source}`);
  if (dir.startsWith(`${source}/`)) throw new Error('DSH_HOME must not place a profile inside the plugin source');
  if (manifest(source).name !== 'agent-studio-dsh' || !stat(join(source, 'plugin.mjs'))?.isFile()) {
    throw new Error(`Missing Agent Studio plugin in ${source}`);
  }
  const pkg = join(dir, 'package.json'), patch = join(dir, 'cordis.patch.yml');
  const profile = { name: 'agent-studio-host-profile', private: true, type: 'module',
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } } };
  // Refuse unmanaged profiles and redirected outputs before replacing anything.
  const extSrc = join(repo, 'packages/agent-studio-extensions');
  const hasExt = existsSync(extSrc);
  const extDst = join(dir, 'agent-studio-extensions');
  const astSrc = join(repo, 'packages/agent-studio-assistant');
  const hasAst = existsSync(astSrc);
  const astDst = join(dir, 'agent-studio-assistant');
  const sdkShimDir = join(dir, 'dsh-agent-studio');
  const sdkShimFile = join(sdkShimDir, 'ext-sdk.mjs');
  if (hasExt) {
    if (realpathSync(extSrc) !== extSrc) throw new Error(`Refusing redirected extensions source: ${extSrc}`);
    if (dir.startsWith(`${extSrc}/`)) throw new Error('DSH_HOME must not place a profile inside extensions source');
    if (manifest(extSrc).name !== 'agent-studio-extensions' || !stat(join(extSrc, 'index.mjs'))?.isFile()) {
      throw new Error(`Missing Agent Studio extensions in ${extSrc}`);
    }
  }
  if (hasAst) {
    if (realpathSync(astSrc) !== astSrc) throw new Error(`Refusing redirected assistant source: ${astSrc}`);
    if (dir.startsWith(`${astSrc}/`)) throw new Error('DSH_HOME must not place a profile inside assistant source');
    if (manifest(astSrc).name !== 'agent-studio-assistant' || !stat(join(astSrc, 'index.mjs'))?.isFile()) {
      throw new Error(`Missing Agent Studio assistant in ${astSrc}`);
    }
  }
  for (const path of [dshHome, profiles, dir, deps, studio, bin, pkg, patch, extDst, astDst, sdkShimDir, sdkShimFile]) {
    if (stat(path)?.isSymbolicLink()) throw new Error(`Refusing profile symlink: ${path}`);
  }
  if (stat(dir) && (!stat(pkg) || manifest(dir).name !== profile.name)) throw new Error(`Unmanaged profile: ${dir}`);
  if (stat(studio) && (realpathSync(studio) !== studio || manifest(studio).name !== 'agent-studio-dsh' ||
      repo === studio || repo.startsWith(`${studio}/`))) throw new Error(`Unsafe plugin directory: ${studio}`);
  if (hasExt && stat(extDst) && (realpathSync(extDst) !== extDst || manifest(extDst).name !== 'agent-studio-extensions' ||
      repo === extDst || repo.startsWith(`${extDst}/`))) throw new Error(`Unsafe extensions directory: ${extDst}`);
  if (hasAst && stat(astDst) && (realpathSync(astDst) !== astDst || manifest(astDst).name !== 'agent-studio-assistant' ||
      repo === astDst || repo.startsWith(`${astDst}/`))) throw new Error(`Unsafe assistant directory: ${astDst}`);
  const cli = join(bin, 'agent-studio'), entry = '../studio/cli/agent-studio.mjs';
  if (stat(cli) && (!stat(cli).isSymbolicLink() || readlinkSync(cli) !== entry)) throw new Error(`Unmanaged CLI: ${cli}`);
  accessSync(join(source, 'cli/agent-studio.mjs'), constants.X_OK);
  for (const dep of links) {
    const file = join(deps, dep);
    if (stat(file) && !stat(file).isSymbolicLink()) throw new Error(`Refusing to replace ${file}`);
  }
  if (checkOnly) return { dir, root, version };
  for (const path of [deps, bin, config.root]) mkdirSync(path, { recursive: true, mode: 0o700 });
  for (const dep of links) {
    const file = join(deps, dep), target = join(root, 'node_modules', dep);
    if (stat(file)) {
      if (existsSync(file) && realpathSync(file) === realpathSync(target)) continue;
      if (realpathSync(deps) !== deps || !stat(file).isSymbolicLink()) throw new Error(`Unsafe dependency link: ${file}`);
      rmSync(file); // The old link, not its SDK.
    }
    symlinkSync(target, file, 'dir');
  }
  const writeFileAtomic = (targetPath, content) => {
    const tmp = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, content);
    renameSync(tmp, targetPath);
  };
  // Transactional multi-package swap: stage all targets first, swap with cross-dir rollback on error, then prune backups (R3).
  const swapTargets = [[source, studio]];
  if (hasExt) swapTargets.push([extSrc, extDst]);
  if (hasAst) swapTargets.push([astSrc, astDst]);
  const nonce = `${process.pid}-${Date.now()}`;
  const prepared = [];
  const swapped = [];
  const copyFilter = path => {
    const name = basename(path);
    return name !== 'node_modules' && name !== 'acceptance' && name !== 'test-fixtures'
      && name !== 'panel-browser.mjs' && name !== 'ext-test-sdk.mjs' && !name.endsWith('.test.mjs');
  };
  try {
    for (const [srcDir, dstDir] of swapTargets) {
      const stage = `${dstDir}.staging-${nonce}`;
      const prev = `${dstDir}.prev-${nonce}`;
      if (stat(stage)) rmSync(stage, { recursive: true, force: true });
      if (stat(prev)) rmSync(prev, { recursive: true, force: true });
      cpSync(srcDir, stage, { recursive: true, filter: copyFilter });
      prepared.push({ dstDir, stage, prev, hadExisting: Boolean(stat(dstDir)) });
    }
    for (const item of prepared) {
      if (item.hadExisting) renameSync(item.dstDir, item.prev);
      renameSync(item.stage, item.dstDir);
      swapped.push(item);
    }
    for (const item of swapped) {
      if (stat(item.prev)) rmSync(item.prev, { recursive: true, force: true });
    }
  } catch (err) {
    for (const item of [...swapped].reverse()) {
      try {
        if (stat(item.dstDir)) rmSync(item.dstDir, { recursive: true, force: true });
        if (item.hadExisting && stat(item.prev)) renameSync(item.prev, item.dstDir);
      } catch { /* best-effort rollback */ }
    }
    for (const item of prepared) {
      if (stat(item.stage)) rmSync(item.stage, { recursive: true, force: true });
      if (item.hadExisting && stat(item.prev) && !stat(item.dstDir)) {
        try { renameSync(item.prev, item.dstDir); } catch { /* ignore */ }
      }
    }
    throw err;
  }
  if (hasExt || hasAst) {
    mkdirSync(sdkShimDir, { recursive: true, mode: 0o700 });
    writeFileAtomic(sdkShimFile, "export * from '../studio/ext-sdk.mjs';\n");
  }
  if (!stat(cli)) symlinkSync(entry, cli);
  // JSON is valid YAML, including paths containing quotes and spaces.
  // Merge into any existing cordis.patch.yml so DSH Web Settings edits (llm-pi-ai, auxiliary-model, locale) survive upgrades.
  let existingEntries = null;
  if (existsSync(patch)) {
    const rawPatch = readFileSync(patch, 'utf8');
    existingEntries = parsePatchEntries(rawPatch, root);
    if (!existingEntries && rawPatch.trim()) {
      const backup = `${patch}.bak-${Date.now()}`;
      writeFileAtomic(backup, rawPatch);
      console.warn(`agent-studio: existing cordis.patch.yml could not be parsed; saved backup to ${backup}`);
    }
  }
  const mergedOverlay = mergePatchOverlay(existingEntries, managedTop, insert, { documentsDirectory });
  writeFileAtomic(pkg, JSON.stringify(profile, null, 2) + '\n');
  writeFileAtomic(patch, JSON.stringify(mergedOverlay, null, 2) + '\n');
  return { dir, root, version };
}

if (import.meta.main ?? (process.argv[1] === fileURLToPath(import.meta.url))) {
  const { HOME: home, DSH_HOME: dshHome, DSH_PROFILE_NAME: name, AGENT_STUDIO_SDK: sdk } = process.env;
  const documentsDirectory = process.env.AGENT_STUDIO_DOCUMENTS_DIR || undefined;
  const checkOnly = process.argv[2] === '--check';
  const { dir, root, version } = installProfile({ repo: resolve(checkout), home, dshHome, name, sdk, documentsDirectory, checkOnly });
  if (!checkOnly) console.log(`Installed dsh profile: ${dir}\nLinked SDK: ${root} (${version})`);
}
