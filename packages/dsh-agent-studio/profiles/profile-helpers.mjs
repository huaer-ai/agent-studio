// Helper functions for ProfileService: catalog diffing & credential reference collection.
const isPlainObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

export function collectCatalogChanges(changed, before, after) {
  const prev = before?.model_config?.providers ?? {};
  const next = after?.model_config?.providers ?? {};
  for (const route of new Set([...Object.keys(prev), ...Object.keys(next)])) {
    const a = prev[route], b = next[route];
    if (a?.api === b?.api && JSON.stringify(a?.models) === JSON.stringify(b?.models)) continue;
    for (const spec of [a, b]) if (Array.isArray(spec?.models) && spec.models.length) changed.add(spec.api);
  }
  return changed;
}

export function collectCredentialRefs(content) {
  const entries = [];
  if (!isPlainObj(content)) return entries;
  const pushRef = (backend, variable, ref) => { if (typeof ref === 'string' && ref) entries.push({ backend, variable, ref }); };
  const pushCredMap = (prefix, map) => {
    if (!isPlainObj(map)) return;
    for (const [name, item] of Object.entries(map)) {
      if (!isPlainObj(item) || !isPlainObj(item.credentials)) continue;
      for (const [v, ref] of Object.entries(item.credentials)) pushRef(prefix ? `${prefix}${name}` : name, v, ref);
    }
  };
  pushCredMap('', content.backends);
  if (isPlainObj(content.git) && isPlainObj(content.git.credentials)) pushRef('git', 'token', content.git.credentials.token);
  if (isPlainObj(content.model_config) && isPlainObj(content.model_config.providers)) {
    for (const [route, provider] of Object.entries(content.model_config.providers)) {
      if (isPlainObj(provider)) pushRef(`model:${route}`, 'apiKeyRef', provider.apiKeyRef);
    }
  }
  pushCredMap('mcp:', content.mcp_servers);
  if (Array.isArray(content.egress_rules)) {
    for (const [i, rule] of content.egress_rules.entries()) if (isPlainObj(rule)) pushRef(`egress:${i}`, 'credential_ref', rule.credential_ref);
  }
  if (Array.isArray(content.plugins)) {
    for (const plugin of content.plugins) if (isPlainObj(plugin)) pushRef(`plugin:${plugin.name ?? 'unnamed'}`, 'credential_ref', plugin.credential_ref);
  }
  if (isPlainObj(content.sandbox_spec)) pushRef('sandbox', 'registry_credential_ref', content.sandbox_spec.registry_credential_ref);
  if (Array.isArray(content.secrets)) for (const ref of content.secrets) pushRef('secret', ref, ref);
  return entries;
}
