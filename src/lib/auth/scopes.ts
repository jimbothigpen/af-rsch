/** Canonical API key scopes shared between server validation and the Settings UI. */
export const API_KEY_SCOPES = [
  'rsch:search:read',
  'rsch:research:run',
  'rsch:rag:read',
  'rsch:rag:write',
  'rsch:data:read',
  'rsch:data:write',
  'rsch:data:delete',
  'rsch:config:write',
  'rsch:admin',
] as const;

export type ApiKeyScope = (typeof API_KEY_SCOPES)[number];
