// Deployment only. The CLI and the profile must resolve the *same* SDK tree
// (including Cordis), even when another dsh is first on PATH. See #104.
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const manifest = dir => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
const stat = path => lstatSync(path, { throwIfNoEntry: false });
const profilePackage = 'agent-studio-host-profile';
const links = ['@deepseek-ai', 'ws', 'yaml'];

export function checkedSdk(path, expected) {
  const root = realpathSync(path);
  for (const name of ['dsh', 'dsh-base', 'dsh-web-app', 'dsh-host-authentication-token', 'dsh-session-data-persisted']) {
    const pkg = manifest(name === 'dsh' ? root : join(root, 'node_modules/@deepseek-ai', name));
    if (pkg.name !== `@deepseek-ai/${name}` || !expected || pkg.version !== expected) {
      throw new Error(`Expected @deepseek-ai/${name}@${expected}, found ${pkg.name}@${pkg.version} in ${root}. Check AGENT_STUDIO_SDK.`);
    }
  }
  if (!stat(join(root, 'lib/bin.js'))?.isFile()) throw new Error(`Missing dsh launcher in ${root}`);
  return root;
}

export function installProfile({ repo, home, dshHome = join(home, '.dsh'), name = 'agent-studio', sdk, documentsDirectory }) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name)) throw new Error('Invalid DSH_PROFILE_NAME');
  if (!isAbsolute(dshHome)) throw new Error('DSH_HOME must be absolute');
  if (documentsDirectory !== undefined && !isAbsolute(documentsDirectory)) {
    throw new Error('AGENT_STUDIO_DOCUMENTS_DIR must be absolute');
  }
  const version = JSON.parse(readFileSync(join(repo, 'scripts/ci/deps.lock.json'), 'utf8')).sdk.version;
  const root = checkedSdk(sdk ?? join(repo, '.deps/lib/node_modules/@deepseek-ai/dsh'), version);
  const source = join(repo, 'packages/dsh-agent-studio');
  const dir = resolve(dshHome, 'profiles', name), modules = join(dir, 'node_modules'), studio = join(dir, 'studio');
  const pkg = join(dir, 'package.json'), patch = join(dir, 'cordis.patch.yml');
  // Only upgrade a Studio-owned profile. Never follow an existing output
  // symlink or leave a populated foreign module tree shadowing the chosen SDK.
  for (const path of [join(dshHome, 'profiles'), dir, modules, studio, pkg, patch]) {
    if (stat(path)?.isSymbolicLink()) throw new Error(`Refusing profile symlink: ${path}`);
  }
  if (stat(dir) && (!stat(pkg) || manifest(dir).name !== profilePackage)) throw new Error(`Unmanaged profile: ${dir}`);
  if (stat(studio) && manifest(studio).name !== 'agent-studio-dsh') throw new Error(`Unmanaged plugin: ${studio}`);
  for (const dep of links) {
    const file = join(modules, dep);
    if (!existsSync(join(root, 'node_modules', dep))) throw new Error(`SDK dependency missing: ${dep}`);
    if (stat(file) && !stat(file).isSymbolicLink()) throw new Error(`Refusing to replace ${file}`);
  }
  mkdirSync(modules, { recursive: true, mode: 0o700 });
  for (const dep of links) {
    const file = join(modules, dep), target = join(root, 'node_modules', dep);
    if (stat(file)) {
      if (existsSync(file) && realpathSync(file) === realpathSync(target)) continue;
      // Remove the link itself, never its target.
      if (realpathSync(modules) !== modules || !stat(file).isSymbolicLink()) throw new Error(`Unsafe SDK link: ${file}`);
      rmSync(file);
    }
    symlinkSync(target, file, 'dir');
  }
  if (stat(studio)) {
    if (realpathSync(studio) !== studio || studio === realpathSync(source)) throw new Error(`Unsafe plugin directory: ${studio}`);
    rmSync(studio, { recursive: true });
  }
  cpSync(source, studio, { recursive: true });
  const packages = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'];
  writeFileSync(pkg, JSON.stringify({ name: profilePackage, private: true, type: 'module', dsh: { profile: { bundles: packages } } }, null, 2) + '\n');
  const config = { root: resolve(home, '.agent-studio/state'), modules: join(repo, '.deps/ssh/node_modules'), daemonDistDir: join(repo, 'daemon/dist') };
  const insert = [{ id: 'agent-studio', name: './studio/plugin.mjs', config }];
  const sidebar = join(repo, '.deps/sidebar/node_modules/dsh-better-sidebar/lib/index.js');
  if (existsSync(sidebar)) insert.push({ id: 'better-sidebar', name: sidebar, config: {} });
  const overlay = [{ id: 'connection', inject: ['webStartup', 'webServer'] }];
  // #105: allow headless deployments to opt in to dsh's first-use local
  // workspace without inventing a central directory for a remote project.
  if (documentsDirectory !== undefined) overlay.push({ id: 'workspace-controller', config: { documentsDirectory } });
  overlay.push({ insert });
  // JSON is YAML, and encodes paths containing quotes or spaces without shell interpolation.
  writeFileSync(patch, JSON.stringify(overlay, null, 2) + '\n');
  return { dir, root, version };
}

if (import.meta.main) {
  const repo = fileURLToPath(new URL('../../../', import.meta.url));
  const { HOME: home, DSH_HOME: dshHome, DSH_PROFILE_NAME: name, AGENT_STUDIO_SDK: sdk } = process.env;
  const documentsDirectory = process.env.AGENT_STUDIO_DOCUMENTS_DIR || undefined;
  const { dir, root, version } = installProfile({ repo, home, dshHome, name, sdk, documentsDirectory });
  console.log(`  Installed dsh profile at: ${dir}\n  Linked SDK packages from: ${root} (${version})`);
}
