// Single narrow control_plane -> extensions_api & assistant_api adapter port (KC-01, Q18, Q19).
// All production control_plane modules import extension & assistant capabilities exclusively through this port.
export * from '../../agent-studio-extensions/index.mjs';
export * from '../../agent-studio-assistant/index.mjs';
