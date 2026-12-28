import { defineErrorCodes } from '@agent-fabric/core/contract';

/** Service-specific HTTP error codes for `af-rsch`. */
export const errorCodes = defineErrorCodes({
  oidc_login_failed: {
    status: 500,
    meaning: 'OIDC login initiation failed',
  },
  oidc_not_configured: {
    status: 400,
    meaning: 'OIDC authentication is not configured',
  },
  local_users_unavailable: {
    status: 503,
    meaning: 'Local user store is not available',
  },
  missing_credentials: {
    status: 400,
    meaning: 'Username and password are required',
  },
  mcp_error: {
    status: 500,
    meaning: 'MCP request failed',
  },
  admin_required: {
    status: 403,
    meaning: 'Admin privileges required',
  },
  auth_unavailable: {
    status: 503,
    meaning: 'Authentication service is unavailable',
  },
  web_search_failed: {
    status: 502,
    meaning: 'Web search failed',
  },
  missing_audio_file: {
    status: 400,
    meaning: 'Audio file is required',
  },
  stt_unavailable: {
    status: 503,
    meaning: 'Speech-to-text is unavailable',
  },
  stt_failed: {
    status: 500,
    meaning: 'Speech-to-text failed',
  },
  missing_text: {
    status: 400,
    meaning: 'Text is required',
  },
  tts_unavailable: {
    status: 503,
    meaning: 'Text-to-speech is unavailable',
  },
  tts_failed: {
    status: 500,
    meaning: 'Text-to-speech failed',
  },
  audit_logs_unavailable: {
    status: 500,
    meaning: 'Audit logs are unavailable',
  },
  failed_to_save_oidc_config: {
    status: 500,
    meaning: 'Failed to save OIDC configuration',
  },
  failed_to_save_model_roles: {
    status: 500,
    meaning: 'Failed to save model role configuration',
  },
  failed_to_save_preferences: {
    status: 500,
    meaning: 'Failed to save user preferences',
  },
});
