// Single narrow control_plane -> extensions_api & assistant_api adapter port (KC-01, Q18, Q19, Q20).
// All production control_plane modules import extension & assistant capabilities exclusively through this port.
import { registerExtensionMigrations } from '../store-migrations.mjs';
import { applyPhaseBMigrations } from '../../agent-studio-extensions/index.mjs';

registerExtensionMigrations(applyPhaseBMigrations);

export * from '../../agent-studio-extensions/index.mjs';
export * from '../../agent-studio-assistant/index.mjs';
