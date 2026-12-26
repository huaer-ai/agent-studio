// Owner RPC & Layer 2 orchestrator handlers for Phase B · M5 zero-hole Port Preview (`preview.*`).
import { StudioError, fields, requireThat, text } from '../store.mjs';
import { inspectPreview } from './preview-inspect.mjs';
import { capturePreviewScreenshot } from './preview-screenshot.mjs';

export async function dispatchPreviewRpc(method, input, signal, principal, { previews, scriptRunner } = {}) {
  if (!method.startsWith('preview.')) return undefined;
  requireThat(Boolean(previews), 'preview-unavailable', 'preview service is not mounted');

  if (method === 'preview.open') {
    fields(input, ['workspace_id', 'environment_id', 'port', 'ttl_minutes'], ['port']);
    const envId = text(input.environment_id ?? input.workspace_id, 'workspace_id');
    return previews.open(principal, {
      workspace_id: envId,
      port: input.port,
      ...(input.ttl_minutes !== undefined ? { ttl_minutes: input.ttl_minutes } : {}),
    }, { signal });
  }

  if (method === 'preview.list') {
    fields(input ?? {}, ['workspace_id', 'environment_id']);
    const envId = input?.environment_id ?? input?.workspace_id;
    return previews.list(principal, {
      ...(envId !== undefined ? { workspace_id: text(envId, 'workspace_id') } : {}),
    });
  }

  if (method === 'preview.extend') {
    fields(input, ['preview_id', 'ttl_minutes'], ['preview_id']);
    return previews.extend(principal, {
      preview_id: text(input.preview_id, 'preview_id'),
      ...(input.ttl_minutes !== undefined ? { ttl_minutes: input.ttl_minutes } : {}),
    });
  }

  if (method === 'preview.close') {
    fields(input, ['preview_id'], ['preview_id']);
    return previews.close(principal, text(input.preview_id, 'preview_id'));
  }

  if (method === 'preview.inspect') {
    fields(input, ['preview_id', 'path'], ['preview_id']);
    return inspectPreview(principal, input, { previews, scriptRunner, signal });
  }

  if (method === 'preview.screenshot') {
    fields(input, ['preview_id', 'path', 'viewport', 'width', 'height', 'full_page', 'wait_ms'], ['preview_id']);
    return capturePreviewScreenshot(principal, input, { previews, signal });
  }

  throw new StudioError('unknown-method', `unknown preview RPC method: ${method}`);
}
