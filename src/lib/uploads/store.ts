import crypto from 'node:crypto';
import BaseEmbedding from '../models/base/embedding';
import UploadManager from './manager';
import { computeSimilarity } from '@agent-fabric/core/ai';
import { Chunk } from '../types';
import { dbRepo } from '../db/repository';
import { rerankItems } from '../models/reranker';
import { logger } from '../logger';

type UploadStoreParams = {
  embeddingModel: BaseEmbedding<any>;
  fileIds: string[];
};

type StoreRecord = {
  embedding: number[];
  content: string;
  fileId: string;
  chunkIndex: number;
  metadata: Record<string, any>;
};

class UploadStore {
  embeddingModel: BaseEmbedding<any>;
  fileIds: string[];
  records: StoreRecord[] = [];
  private loaded = false;

  constructor(private params: UploadStoreParams) {
    this.embeddingModel = params.embeddingModel;
    this.fileIds = params.fileIds;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;

    const fileMap = new Map<string, string>();
    await Promise.all(
      this.fileIds.map(async (fileId) => {
        const file = await UploadManager.getFileAsync(fileId);
        if (!file) {
          throw new Error(`File with ID ${fileId} not found`);
        }
        fileMap.set(fileId, file.name);
        const chunks = await UploadManager.getFileChunksAsync(fileId);
        this.records.push(
          ...chunks.map((chunk, chunkIndex) => ({
            embedding: chunk.embedding,
            content: chunk.content,
            fileId,
            chunkIndex,
            metadata: {
              fileName: file.name,
              title: file.name,
              url: `file_id://${file.id}`,
            },
          })),
        );
      }),
    );
  }

  private static chunkKey(
    fileId: string,
    chunkIndex: number,
    content: string,
  ): string {
    return crypto
      .createHash('sha256')
      .update(`${fileId}:${chunkIndex}:${content}`)
      .digest('hex');
  }

  async query(queries: string[], topK: number): Promise<Chunk[]> {
    if (this.fileIds.length === 0 || queries.length === 0) {
      return [];
    }

    const queryEmbeddings = await this.embeddingModel.embedText(queries);

    // Fast path: use pgvector halfvec(2560) HNSW when running on Postgres
    const pgVectorCandidateLists: {
      chunkKey: string;
      chunk: Chunk;
      score: number;
    }[][] = [];
    let usedPgVector = true;

    const fileNames = new Map<string, string>();
    await Promise.all(
      this.fileIds.map(async (fileId) => {
        const f = await UploadManager.getFileAsync(fileId);
        if (f) fileNames.set(fileId, f.name);
      }),
    );

    for (const qEmb of queryEmbeddings) {
      const hits = await dbRepo.searchUploadChunksPgVector(
        this.fileIds,
        qEmb,
        Math.max(topK * 3, 30),
      );
      if (!hits) {
        usedPgVector = false;
        break;
      }
      pgVectorCandidateLists.push(
        hits.map((h) => {
          const fileName = fileNames.get(h.fileId) || 'Uploaded File';
          return {
            chunkKey: UploadStore.chunkKey(h.fileId, h.chunkIndex, h.content),
            chunk: {
              content: h.content,
              metadata: {
                fileName,
                title: fileName,
                url: `file_id://${h.fileId}`,
                fileId: h.fileId,
                chunkIndex: h.chunkIndex,
              },
            },
            score: h.score,
          };
        }),
      );
    }

    let results = pgVectorCandidateLists;

    if (!usedPgVector) {
      await this.ensureLoaded();
      if (this.records.length === 0) return [];

      const expectedDim = queryEmbeddings[0]?.length;
      const mismatchedIndices: number[] = [];
      if (expectedDim) {
        this.records.forEach((record, idx) => {
          if (
            !Array.isArray(record.embedding) ||
            record.embedding.length !== expectedDim
          ) {
            mismatchedIndices.push(idx);
          }
        });
      }

      if (mismatchedIndices.length > 0) {
        logger.warn(
          'UploadStore detected chunks with mismatched embedding dimensions; re-embedding in memory',
          { mismatchedCount: mismatchedIndices.length, expectedDim },
        );
        const reEmbedded = await this.embeddingModel.embedText(
          mismatchedIndices.map((idx) => this.records[idx].content),
        );
        mismatchedIndices.forEach((recordIdx, i) => {
          if (reEmbedded[i]) {
            this.records[recordIdx].embedding = reEmbedded[i];
          }
        });
      }

      results = [];
      await Promise.all(
        queryEmbeddings.map(async (query) => {
          const similarities = this.records
            .filter(
              (record) =>
                Array.isArray(record.embedding) &&
                record.embedding.length === query.length,
            )
            .map((record) => ({
              chunkKey: UploadStore.chunkKey(
                record.fileId,
                record.chunkIndex,
                record.content,
              ),
              chunk: {
                content: record.content,
                metadata: {
                  ...record.metadata,
                  fileId: record.fileId,
                  chunkIndex: record.chunkIndex,
                },
              } as Chunk,
              score: computeSimilarity(query, record.embedding),
            }))
            .sort((a, b) => b.score - a.score);

          results.push(similarities);
        }),
      );
    }

    const chunkMap: Map<string, Chunk> = new Map();
    const scoreMap: Map<string, number> = new Map();
    const k = 60;

    for (let i = 0; i < results.length; i++) {
      for (let j = 0; j < results[i].length; j++) {
        const item = results[i][j];
        chunkMap.set(item.chunkKey, item.chunk);
        scoreMap.set(
          item.chunkKey,
          (scoreMap.get(item.chunkKey) || 0) + item.score / (j + 1 + k),
        );
      }
    }

    const candidates = Array.from(scoreMap.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([chunkKey]) => chunkMap.get(chunkKey)!)
      .slice(0, Math.max(topK * 4, 40));

    const { items: reranked } = await rerankItems(
      queries.join(' '),
      candidates,
      (c) => c.content,
      topK,
    );

    return reranked;
  }

  static getFileData(
    fileIds: string[],
  ): { fileName: string; initialContent: string }[] {
    const filesData: { fileName: string; initialContent: string }[] = [];

    fileIds.forEach((fileId) => {
      const file = UploadManager.getFile(fileId);
      if (!file) return;
      const chunks = UploadManager.getFileChunks(fileId);
      filesData.push({
        fileName: file.name,
        initialContent: chunks
          .slice(0, 3)
          .map((c) => c.content)
          .join('\n---\n'),
      });
    });

    return filesData;
  }

  static async getFileDataAsync(
    fileIds: string[],
  ): Promise<{ fileName: string; initialContent: string }[]> {
    const filesData: { fileName: string; initialContent: string }[] = [];

    await Promise.all(
      fileIds.map(async (fileId) => {
        const file = await UploadManager.getFileAsync(fileId);
        if (!file) return;
        const chunks = await UploadManager.getFileChunksAsync(fileId);
        filesData.push({
          fileName: file.name,
          initialContent: chunks
            .slice(0, 3)
            .map((c) => c.content)
            .join('\n---\n'),
        });
      }),
    );

    return filesData;
  }
}

export default UploadStore;
