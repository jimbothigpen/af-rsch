import path from 'node:path';
import {
  LocalStorageProvider,
  S3StorageProvider,
  createBlobStorage,
  resolveS3StorageConfig,
  testS3Config as coreTestS3Config,
  type BlobStorageHealth,
  type BlobStorageProvider,
  type S3StorageConfig,
} from '@agent-fabric/core/storage';
import {
  BootstrapS3Config,
  getBootstrapConfig,
} from '../config/bootstrap';
import { getEnvOrFile } from '@/lib/config/env';

export { LocalStorageProvider, S3StorageProvider, resolveS3StorageConfig };
export type { BlobStorageHealth, BlobStorageProvider, S3StorageConfig };

function getLocalBlobDir(): string {
  return path.join(getEnvOrFile('DATA_DIR') || process.cwd(), 'data', 'blobs');
}

export function getBlobStorage(): BlobStorageProvider {
  const cfg = getBootstrapConfig().s3;
  return createBlobStorage({
    s3: cfg,
    localDir: getLocalBlobDir(),
  });
}

export async function testS3Config(
  cfg: BootstrapS3Config,
): Promise<BlobStorageHealth> {
  return coreTestS3Config(cfg, { localDir: getLocalBlobDir() });
}
