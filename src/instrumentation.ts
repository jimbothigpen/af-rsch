import { errorFields, logger } from './lib/logger';

export const register = async () => {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { installDrain } = await import('@agent-fabric/core/ops');
    installDrain();

    // Before connecting: createDbClient refuses the same deployment, and the
    // catch below would only log it.
    const checkHaTopology = async () => {
      try {
        const { assertRschHaTopology } = await import('./lib/db/client');
        assertRschHaTopology();
      } catch (error) {
        logger.error('HA topology configuration is invalid', errorFields(error));
        throw error;
      }
    };
    await checkHaTopology();

    try {
      const { connectDb } = await import('./lib/db/client');
      await connectDb();
      logger.info('Running database migrations');
      const { runMigrations } = await import('./lib/db/migrate');
      await runMigrations();
      logger.info('Database migrations completed successfully');
      // Only on a migrated database: each deletion needs core's audit table.
      const { startApiKeyPurge } = await import('./lib/auth/apiKeys');
      await startApiKeyPurge();
    } catch (error) {
      logger.error('Failed to run database migrations', errorFields(error));
    }

    try {
      const { default: configManager } = await import('./lib/config/index');
      await configManager.hydrateFromDatabase(true);
    } catch (error) {
      logger.error('Failed to hydrate runtime config from database', errorFields(error));
    }

    // Again: the saved settings are in force now.
    await checkHaTopology();

    // Before the secret check, so a clear LOCAL_ADMIN_PASSWORD gets its own message.
    // Tolerate only unconfigured auth at boot (logging an error and refusing
    // anonymous requests at runtime without falling back to open-dev).
    try {
      const { assertNoClearLocalAdminPassword } = await import('./lib/auth/local');
      assertNoClearLocalAdminPassword();
      const { getAuthMode } = await import('./lib/auth/config');
      const authMode = await getAuthMode(process.env.HOSTNAME);
      if (!authMode.configured && authMode.mode !== 'open-dev') {
        logger.error(
          'No authentication is configured; anonymous callers are refused (401/403). Configure OIDC_* or LOCAL_ADMIN_* credentials.',
        );
      }
    } catch (error) {
      logger.error('Authentication configuration is invalid', errorFields(error));
      throw error;
    }

    try {
      const { assertProductionSecrets } = await import('./lib/config/secrets');
      assertProductionSecrets();
    } catch (error) {
      logger.error('Secret configuration is invalid', errorFields(error));
      throw error;
    }

    try {
      const { checkMcpToolContract } = await import('./lib/mcp/contract');
      checkMcpToolContract();
    } catch (error) {
      logger.error('Failed to check the MCP tool contract', errorFields(error));
    }

    try {
      const { startRagRefreshScheduler } = await import('./lib/rag/scheduler');
      startRagRefreshScheduler();
    } catch (error) {
      logger.error('Failed to start RAG refresh scheduler', errorFields(error));
    }

    // Not awaited: an unreachable MCP server must not hold up startup.
    try {
      const { startMcpEventsIngest } = await import('./lib/rag/mcpEvents');
      startMcpEventsIngest();
    } catch (error) {
      logger.error('Failed to start MCP event subscription', errorFields(error));
    }
  }
};
