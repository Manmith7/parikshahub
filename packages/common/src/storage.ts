import { createHash } from 'node:crypto';
import {
  CreateBucketCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { logger } from './logger.ts';

/** Files live in object storage, never in the database. Buckets are private. */
export const BUCKETS = {
  photos: 'photos',
  sheets: 'sheets',
  admitCards: 'admit-cards',
  exports: 'exports',
} as const;

export interface StorageConfig {
  endpoint: string;
  publicEndpoint?: string;
  region: string;
  accessKey: string;
  secretKey: string;
}

export interface PutResult {
  sha256: string;
  bytes: number;
}

export interface Storage {
  ensureBuckets(names: readonly string[]): Promise<void>;
  put(bucket: string, key: string, body: Buffer, contentType?: string): Promise<PutResult>;
  getBytes(bucket: string, key: string): Promise<Buffer>;
  exists(bucket: string, key: string): Promise<boolean>;
  /** Short-lived URL a browser can use directly, so file bytes never pass through the API. */
  presignGet(bucket: string, key: string, ttlSeconds: number): Promise<string>;
}

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export function createStorage(cfg: StorageConfig): Storage {
  const make = (endpoint: string) =>
    new S3Client({
      endpoint,
      region: cfg.region,
      forcePathStyle: true,
      credentials: { accessKeyId: cfg.accessKey, secretAccessKey: cfg.secretKey },
    });
  const client = make(cfg.endpoint);
  const signer = make(cfg.publicEndpoint ?? cfg.endpoint);

  return {
    async ensureBuckets(names) {
      for (const Bucket of names) {
        try {
          await client.send(new CreateBucketCommand({ Bucket }));
          logger.info({ bucket: Bucket }, 'bucket created');
        } catch (err) {
          const name = (err as { name?: string }).name;
          if (name !== 'BucketAlreadyOwnedByYou' && name !== 'BucketAlreadyExists') throw err;
        }
      }
    },
    async put(bucket, key, body, contentType = 'application/octet-stream') {
      const sha256 = sha256Hex(body);
      await client.send(
        new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType, Metadata: { sha256 } }),
      );
      return { sha256, bytes: body.length };
    },
    async getBytes(bucket, key) {
      const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      if (!out.Body) throw new Error(`empty object ${bucket}/${key}`);
      return Buffer.from(await out.Body.transformToByteArray());
    },
    async exists(bucket, key) {
      try {
        await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
        return true;
      } catch (err) {
        const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
        if (status === 404) return false;
        throw err;
      }
    },
    async presignGet(bucket, key, ttlSeconds) {
      return getSignedUrl(signer, new GetObjectCommand({ Bucket: bucket, Key: key }), { expiresIn: ttlSeconds });
    },
  };
}
