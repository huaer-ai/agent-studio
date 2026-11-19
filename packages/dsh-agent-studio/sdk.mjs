// Environment-driven SDK root for the private Studio composition.
// The deployment may live outside the original build host; AGENT_STUDIO_SDK wins.
export const SDK_ROOT = process.env.AGENT_STUDIO_SDK ?? '/home/ubuntu/.npm-global/lib/node_modules/@deepseek-ai/dsh';
export const SDK_NODE = 'file://' + SDK_ROOT + '/node_modules/';
export const SDK_FILE = SDK_NODE + '@deepseek-ai/';
