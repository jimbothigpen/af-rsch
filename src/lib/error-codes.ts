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
});
