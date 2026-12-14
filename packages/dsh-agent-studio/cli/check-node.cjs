// The pinned SDK and Codex plugin require the same runtime. npm only warns
// about an unsupported version, and semver is not installed at preflight.
const range = '^24.22.3 || >=26.13.1';
function supported(version) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return false;
  const [major, minor, patch] = version.split('.').map(Number);
  if (major === 24) return minor > 22 || (minor === 22 && patch >= 3);
  if (major === 26) return minor > 13 || (minor === 13 && patch >= 1);
  return major > 26;
}

if (require.main === module && !supported(process.versions.node)) {
  console.error(`The pinned dsh requires Node.js ${range}; found ${process.version}. Switch Node.js before installing.`);
  process.exitCode = 2;
}
module.exports = { range, supported };
