import fs from 'node:fs';
import path from 'node:path';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import {
  BootstrapS3Config,
  getBootstrapConfig,
} from '../config/bootstrap';

export interface BlobStorageHealth {
  backend: 'local' | 's3';
  ok: boolean;
  latencyMs: number;
  bucket?: string;
  endpoint?: string;
  error?: string;
}

export interface BlobStorageProvider {
  readonly backend: 'local' | 's3';
  putObject(key: string, body: Buffer, contentType?: string): Promise<string>;
  getObject(key: string): Promise<Buffer | null>;
  deleteObject(key: string): Promise<void>;
  healthCheck(): Promise<BlobStorageHealth>;
}

export class LocalStorageProvider implements BlobStorageProvider {
  readonly backend = 'local' as const;
  private baseDir: string;

  constructor(baseDir?: string) {
    this.baseDir =
      baseDir ||
      path.join(process.env.DATA_DIR || process.cwd(), 'data', 'blobs');
  }

  private resolvePath(key: string): string {
    const safeKey = key.replace(/^\/+/, '').replace(/\.\./g, '_');
    return path.join(this.baseDir, safeKey);
  }

  async putObject(key: string, body: Buffer): Promise<string> {
    const target = this.resolvePath(key);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body);
    return key;
  }

  async getObject(key: string): Promise<Buffer | null> {
    const target = this.resolvePath(key);
    if (!fs.existsSync(target)) return null;
    return fs.readFileSync(target);
  }

  async deleteObject(key: string): Promise<void> {
    const target = this.resolvePath(key);
    if (fs.existsSync(target)) {
      fs.unlinkSync(target);
    }
  }

  async healthCheck(): Promise<BlobStorageHealth> {
    const start = Date.now();
    try {
      fs.mkdirSync(this.baseDir, { recursive: true });
      return {
        backend: 'local',
        ok: true,
        latencyMs: Date.now() - start,
      };
    } catch (err) {
      return {
        backend: 'local',
        ok: false,
        latencyMs: Date.now() - start,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

export class S3StorageProvider implements BlobStorageProvider {
  readonly backend = 's3' as const;
  private client: S3Client;
  private cfg: BootstrapS3Config;

  constructor(cfg: BootstrapS3Config) {
    this.cfg = cfg;
    this.client = new S3Client({
      region: cfg.region || 'us-east-1',
      endpoint: cfg.endpoint || undefined,
      forcePathStyle: cfg.forcePathStyle !== false,
      credentials:
        cfg.accessKey && cfg.secretKey
          ? {
              accessKeyId: cfg.accessKey,
              secretAccessKey: cfg.secretKey,
            }
          : undefined,
    });
  }

  async putObject(
    key: string,
    body: Buffer,
    contentType = 'application/octet-stream',
  ): Promise<string> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.cfg.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      }),
    );
    return key;
  }

  async getObject(key: string): Promise<Buffer | null> {
    try {
      const res = await this.client.send(
        new GetObjectCommand({
          Bucket: this.cfg.bucket,
          Key: key,
        }),
      );
      if (!res.Body) return null;
      const bytes = await res.Body.transformToByteArray();
      return Buffer.from(bytes);
    } catch (err: any) {
      if (err?.name === 'NoSuchKey' || err?.$metadata?.httpStatusCode === 404) {
        return null;
      }
      throw err;
    }
  }

  async deleteObject(key: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({
        Bucket: this.cfg.bucket,
        Key: key,
      }),
    );
  }

  async healthCheck(): Promise<BlobStorageHealth> {
    const start = Date.now();
    try {
      await this.client.send(
        new HeadBucketCommand({
          Bucket: this.cfg.bucket,
        }),
      );
      return {
        backend: 's3',
        ok: true,
        latencyMs: Date.now() - start,
        bucket: this.cfg.bucket,
        endpoint: this.cfg.endpoint,
      };
    } catch (err) {
      return {
        backend: 's3',
        ok: false,
        latencyMs: Date.now() - start,
        bucket: this.cfg.bucket,
        endpoint: this.cfg.endpoint,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}

export function getBlobStorage(): BlobStorageProvider {
  const cfg = getBootstrapConfig().s3;
  if (cfg.enabled && cfg.endpoint && cfg.bucket) {
    return new S3StorageProvider(cfg);
  }
  return new LocalStorageProvider();
}

export async function testS3Config(
  cfg: BootstrapS3Config,
): Promise<BlobStorageHealth> {
  if (!cfg.enabled) {
    return new LocalStorageProvider().healthCheck();
  }
  return new S3StorageProvider(cfg).healthCheck();
}
