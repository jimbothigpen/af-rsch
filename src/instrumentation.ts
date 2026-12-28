export const register = async () => {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    try {
      const { assertRschHaTopology } = await import('./lib/db/client');
      assertRschHaTopology();
    } catch (error) {
      console.error('HA topology configuration is invalid:', error);
      throw error;
    }

    try {
      const { connectDb } = await import('./lib/db/client');
      await connectDb();
      console.log('Running database migrations...');
      const { runMigrations } = await import('./lib/db/migrate');
      await runMigrations();
      console.log('Database migrations completed successfully');
    } catch (error) {
      console.error('Failed to run database migrations:', error);
    }

    try {
      const { default: configManager } = await import('./lib/config/index');
      await configManager.hydrateFromDatabase();
    } catch (error) {
      console.error('Failed to hydrate runtime config from database:', error);
    }

    // Before the secret check, so a clear LOCAL_ADMIN_PASSWORD gets its own message.
    try {
      const { assertAuthConfigured } = await import('./lib/auth/config');
      await assertAuthConfigured(process.env.HOSTNAME);
    } catch (error) {
      console.error('Authentication configuration is invalid:', error);
      throw error;
    }

    try {
      const { assertProductionSecrets } = await import('./lib/config/secrets');
      assertProductionSecrets();
    } catch (error) {
      console.error('Secret configuration is invalid:', error);
      throw error;
    }

    try {
      const { startRagRefreshScheduler } = await import('./lib/rag/scheduler');
      startRagRefreshScheduler();
    } catch (error) {
      console.error('Failed to start RAG refresh scheduler:', error);
    }
  }
};
