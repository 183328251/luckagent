import { createHmac } from 'node:crypto';

/** Separate tool credentials from the owner token used by the admin console. */
export function bridgeAgentToken(secret: string): string {
  return `agent-v1.${createHmac('sha256', secret).update('luckagent:bridge-agent:v1').digest('base64url')}`;
}

export function isBridgeAgentRoute(method: string, url: string): boolean {
  const pathname = url.split('?')[0];
  if (method === 'GET' && ['/api/bots', '/api/status', '/api/skills', '/api/peers', '/api/stats'].includes(pathname)) return true;
  if (method === 'POST' && ['/api/talk', '/api/tasks', '/api/route', '/api/tts'].includes(pathname)) return true;
  if (method === 'GET' && pathname.startsWith('/api/talk/')) return true;
  return ['/api/agent-teams', '/api/schedule'].some(prefix => pathname === prefix || pathname.startsWith(`${prefix}/`));
}
