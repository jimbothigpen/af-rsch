import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { Mutex } from 'async-mutex';
import BaseEmbedding from '../models/base/embedding';
import { splitText } from '@agent-fabric/core/ai';
import { PDFParse } from 'pdf-parse';
import { CanvasFactory } from 'pdf-parse/worker';
import officeParser from 'officeparser';
import { dbRepo } from '../db/repository';
import { getBlobStorage } from '../storage';
import { extractTextWithOcr, transcribeAudio } from '../models/specialists';
import { errorFields, logger } from '../logger';
import { getEnvOrFile } from '@/lib/config/env';

const supportedMimeTypes = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
  'text/markdown',
  'image/png',
  'image/jpeg',
  'image/webp',
  'audio/mpeg',
  'audio/wav',
  'audio/mp4',
  'audio/x-m4a',
  'audio/ogg',
  'audio/webm',
] as const;

type SupportedMimeType = (typeof supportedMimeTypes)[number];

type UploadManagerParams = {
  embeddingModel: BaseEmbedding<Record<string, unknown>>;
  embeddingModelKey?: string;
  userId?: string | null;
  tenantId?: string | null;
};

export type RecordedFile = {
  id: string;
  name: string;
  userId?: string | null;
  tenantId?: string | null;
  filePath?: string | null;
  contentPath?: string | null;
  s3Key?: string | null;
  uploadedAt: string;
};

type FileRes = {
  fileName: string;
  fileExtension: string;
  fileId: string;
};

class UploadManager {
  private embeddingModel: BaseEmbedding<Record<string, unknown>>;
  private embeddingModelKey?: string;
  private userId?: string | null;
  private tenantId?: string | null;
  private static recordMutex = new Mutex();
  static uploadsDir = path.join(
    getEnvOrFile('DATA_DIR') || process.cwd(),
    'data',
    'uploads',
  );
  static uploadedFilesRecordPath = path.join(
    this.uploadsDir,
    'uploaded_files.json',
  );

  constructor(private params: UploadManagerParams) {
    this.embeddingModel = params.embeddingModel;
    this.embeddingModelKey = params.embeddingModelKey;
    this.userId = params.userId;
    this.tenantId = params.tenantId;
  }

  private static getLegacyRecordedFiles(): RecordedFile[] {
    if (!fs.existsSync(UploadManager.uploadedFilesRecordPath)) {
      return [];
    }
    try {
      const data = fs.readFileSync(
        UploadManager.uploadedFilesRecordPath,
        'utf-8',
      );
      return JSON.parse(data).files || [];
    } catch {
      return [];
    }
  }

  static getFile(fileId: string): RecordedFile | null {
    const recordedFiles = this.getLegacyRecordedFiles();
    return recordedFiles.find((f) => f.id === fileId) || null;
  }

  static async getFileAsync(fileId: string): Promise<RecordedFile | null> {
    try {
      const row = await dbRepo.getUploadFile(fileId);
      if (row) {
        return {
          id: row.id,
          name: row.name,
          userId: row.userId ?? null,
          tenantId: row.tenantId ?? 'default',
          filePath: row.localPath,
          s3Key: row.s3Key,
          uploadedAt: row.createdAt,
        };
      }
    } catch (err) {
      logger.warn(
        'UploadManager.getFileAsync DB lookup failed, falling back to legacy JSON',
        errorFields(err),
      );
    }
    return this.getFile(fileId);
  }

  static getFileChunks(
    fileId: string,
  ): { content: string; embedding: number[] }[] {
    try {
      const recordedFile = this.getFile(fileId);
      if (!recordedFile?.contentPath) return [];
      const contentData = JSON.parse(
        fs.readFileSync(recordedFile.contentPath, 'utf-8'),
      );
      return contentData.chunks || [];
    } catch (err) {
      logger.warn('Error getting legacy file chunks', errorFields(err));
      return [];
    }
  }

  static async getFileChunksAsync(
    fileId: string,
  ): Promise<{ content: string; embedding: number[] }[]> {
    try {
      const dbChunks = await dbRepo.getUploadChunksByFileIds([fileId]);
      if (dbChunks.length > 0) {
        return dbChunks.map((c) => ({
          content: c.content,
          embedding: c.embedding,
        }));
      }
    } catch (err) {
      logger.warn(
        'UploadManager.getFileChunksAsync DB lookup failed, falling back to legacy JSON',
        errorFields(err),
      );
    }
    return this.getFileChunks(fileId);
  }

  private async extractChunksAndEmbed(
    buffer: Buffer,
    fileType: SupportedMimeType,
    fileExtension: string,
    fileName = 'upload',
  ): Promise<{ content: string; embedding: number[] }[]> {
    let text = '';

    if (fileType === 'text/plain' || fileType === 'text/markdown') {
      text = buffer.toString('utf-8');
    } else if (fileType === 'application/pdf') {
      const pdf = new PDFParse({
        data: buffer,
        CanvasFactory,
      });
      const parsed = await pdf.getText();
      text = parsed.text || '';
      if (text.trim().length < 20) {
        const ocrFallback = await extractTextWithOcr(buffer, fileType);
        if (ocrFallback) {
          text = ocrFallback;
        }
      }
    } else if (
      fileType ===
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    ) {
      const tmpFile = path.join(
        os.tmpdir(),
        `af-rsch-docx-${crypto.randomBytes(8).toString('hex')}.${fileExtension || 'docx'}`,
      );
      fs.writeFileSync(tmpFile, buffer);
      try {
        const parsed = await officeParser.parseOffice(tmpFile);
        text = (await parsed.to('text')).value;
      } finally {
        fs.rmSync(tmpFile, { force: true });
      }
    } else if (fileType.startsWith('image/')) {
      const ocrText = await extractTextWithOcr(buffer, fileType);
      text =
        ocrText ||
        `[Image uploaded: ${fileName}. OCR model unavailable or returned no text.]`;
    } else if (fileType.startsWith('audio/')) {
      const transcript = await transcribeAudio(buffer, fileName, fileType);
      text =
        transcript?.text ||
        `[Audio uploaded: ${fileName}. STT model unavailable or returned no transcript.]`;
    } else {
      throw new Error(`Unsupported file type: ${fileType}`);
    }

    const chunks = splitText(text, 512, 128);
    if (chunks.length === 0) return [];
    const embeddings = await this.embeddingModel.embedText(chunks);

    return chunks.map((content, idx) => ({
      content,
      embedding: embeddings[idx] || [],
    }));
  }

  async processFiles(files: File[]): Promise<FileRes[]> {
    const processedFiles: FileRes[] = [];
    const storage = getBlobStorage();

    await Promise.all(
      files.map(async (file) => {
        if (!(supportedMimeTypes as unknown as string[]).includes(file.type)) {
          throw new Error(`File type ${file.type} not supported`);
        }

        const fileId = crypto.randomBytes(16).toString('hex');
        const fileExtension = file.name.split('.').pop() || 'bin';
        const buffer = Buffer.from(await file.arrayBuffer());
        const objectKey = `uploads/${this.userId || 'default'}/${fileId}.${fileExtension}`;

        // Fail-open raw blob archival (S3 or local blob dir)
        let s3Key: string | null = null;
        let localPath: string | null = null;
        try {
          const storedKey = await storage.putObject(
            objectKey,
            buffer,
            file.type || 'application/octet-stream',
          );
          if (storage.backend === 's3') {
            s3Key = storedKey;
          } else {
            localPath = storedKey;
          }
        } catch (err) {
          logger.warn('Blob archival fail-open', {
            backend: storage.backend,
            ...errorFields(err),
          });
        }

        const embeddedChunks = await this.extractChunksAndEmbed(
          buffer,
          file.type as SupportedMimeType,
          fileExtension,
          file.name,
        );

        const now = new Date().toISOString();
        await dbRepo.createUploadFile({
          id: fileId,
          userId: this.userId ?? null,
          tenantId: this.tenantId ?? 'default',
          name: file.name,
          mimeType: file.type,
          sizeBytes: buffer.length,
          s3Key,
          localPath,
          embeddingModel: this.embeddingModelKey ?? null,
          createdAt: now,
        });

        await dbRepo.insertUploadChunks(
          embeddedChunks.map((c, idx) => ({
            fileId,
            chunkIndex: idx,
            content: c.content,
            embedding: c.embedding,
          })),
        );

        processedFiles.push({
          fileExtension,
          fileId,
          fileName: file.name,
        });
      }),
    );

    return processedFiles;
  }
}

export default UploadManager;
