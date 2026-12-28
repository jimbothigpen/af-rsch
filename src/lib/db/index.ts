import { getSqliteDb } from './client';
export { dbRepo } from './repository';
export {
  connectDb,
  getDbBackend,
  getPgDb,
  getPgPool,
  getPgReadDb,
  getPgReadPool,
  getSqliteDb,
  getSqliteInstance,
  closeDbConnections,
} from './client';

// Lazy Proxy preserving legacy `import db from '@/lib/db'` compatibility for SQLite callers
const legacyDbProxy = new Proxy({} as ReturnType<typeof getSqliteDb>, {
  get(_target, prop) {
    const db = getSqliteDb() as any;
    const val = db[prop];
    return typeof val === 'function' ? val.bind(db) : val;
  },
});

export default legacyDbProxy;
