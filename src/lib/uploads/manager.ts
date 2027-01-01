import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import fs from 'node:fs';
import BaseEmbedding from '../models/base/embedding';
import { splitText } from '@agent-fabric/core/ai';
import { PDFParse } from 'pdf-parse';
import { CanvasFactory } from 'pdf-parse/worker';
import officeParser from 'officeparser';
import { dbRepo } from '../db/repository';
import { getBlobStorage } from '../storage';
import { extractTextWithOcr, transcribeAudio } from '../models/specialists';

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
  constructor(private params: UploadManagerParams) {
    this.embeddingModel = params.embeddingModel;
    this.embeddingModelKey = params.embeddingModelKey;
    this.userId = params.userId;
    this.tenantId = params.tenantId;
  }

  static async getFileAsync(fileId: string): Promise<RecordedFile | null> {
    const row = await dbRepo.getUploadFile(fileId);
    if (!row) return null;
    return {
      id: row.id,
      name: row.name,
      userId: row.userId ?? null,
      tenantId: row.tenantId ?? 'default',
      s3Key: row.s3Key,
      uploadedAt: row.createdAt,
    };
  }

  static async getFileChunksAsync(
    fileId: string,
  ): Promise<{ content: string; embedding: number[] }[]> {
    const chunks = await dbRepo.getUploadChunksByFileIds([fileId]);
    return chunks.map((c) => ({
      content: c.content,
      embedding: c.embedding,
    }));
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

        // The original goes to S3 only: local disk does not survive a redeploy.
        // A failed put fails the upload.
        const s3Key =
          storage.backend === 's3'
            ? await storage.putObject(
                objectKey,
                buffer,
                file.type || 'application/octet-stream',
              )
            : null;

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
          localPath: null,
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
