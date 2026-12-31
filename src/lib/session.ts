import { EventEmitter } from 'stream';
import { applyPatch, type Operation } from 'rfc6902';
import { Block, Chunk } from './types';
import {
  getRedisClient,
  getRedisKeyPrefix,
  isRedisEnabled,
  publishChannel,
  subscribeChannel,
} from './cache';
import { errorFields, logger } from './logger';

const globalForSessions = globalThis as unknown as {
  _sessionManagerSessions?: Map<string, SessionManager>;
};
const sessions =
  globalForSessions._sessionManagerSessions || new Map<string, SessionManager>();
globalForSessions._sessionManagerSessions = sessions;

const SESSION_TTL_SECONDS = 30 * 60;
const SESSION_TTL_MS = SESSION_TTL_SECONDS * 1000;
const MAX_REPLAY_EVENTS = 2000;

export type SessionEventData =
  | { type: 'response'; data: string }
  | { type: 'searchResults'; data: Chunk[] }
  | { type: 'block'; block: Block | { id: string; type: string; data: unknown } }
  | { type: 'updateBlock'; blockId: string; patch: Operation[] }
  | { type: 'researchComplete' }
  | { type?: undefined; [key: string]: unknown };

interface SessionEventEnvelope {
  seq: number;
  event: string;
  data: SessionEventData;
}

class SessionManager {
  private static sessions: Map<string, SessionManager> = sessions;
  readonly id: string;
  readonly ownerUserId: string | null;
  readonly ownerTenantId: string;
  private blocks = new Map<string, Block>();
  private events: { event: string; data: SessionEventData }[] = [];
  private seq = 0;
  private emitter = new EventEmitter();
  private readonly remoteOnly: boolean;

  constructor(
    id?: string,
    remoteOnly = false,
    owner?: { userId?: string | null; tenantId?: string },
  ) {
    this.id = id ?? crypto.randomUUID();
    this.remoteOnly = remoteOnly;
    this.ownerUserId = owner?.userId ?? null;
    this.ownerTenantId = owner?.tenantId?.trim() || 'default';

    if (!remoteOnly) {
      const timer = setTimeout(() => {
        SessionManager.sessions.delete(this.id);
      }, SESSION_TTL_MS);
      timer.unref?.();
    }
  }

  private static eventsRedisKey(id: string): string {
    return `${getRedisKeyPrefix()}session:${id}:events`;
  }

  private static pubsubChannel(id: string): string {
    return `session:${id}:pub`;
  }

  static getSession(id: string): SessionManager | undefined {
    return this.sessions.get(id);
  }

  /**
   * Multi-replica aware session lookup: returns local session if present,
   * otherwise checks Redis for an active/recent session started on another replica.
   */
  static async getSessionAsync(id: string): Promise<SessionManager | undefined> {
    const local = this.sessions.get(id);
    if (local) return local;

    if (!isRedisEnabled()) return undefined;
    const client = getRedisClient();
    if (!client) return undefined;

    try {
      const exists = await client.exists(SessionManager.eventsRedisKey(id));
      if (exists > 0) {
        let owner: { userId?: string | null; tenantId?: string } | undefined;
        try {
          const rawMeta = await client.get(
            `${getRedisKeyPrefix()}session:${id}:meta`,
          );
          if (rawMeta) owner = JSON.parse(rawMeta);
        } catch {
          // ignore
        }
        return new SessionManager(id, true, owner);
      }
    } catch (err) {
      logger.warn('SessionManager.getSessionAsync Redis fail-open', {
        sessionId: id,
        ...errorFields(err),
      });
    }

    return undefined;
  }

  static getAllSessions(): SessionManager[] {
    return Array.from(this.sessions.values());
  }

  static createSession(owner?: {
    userId?: string | null;
    tenantId?: string;
  }): SessionManager {
    const session = new SessionManager(undefined, false, owner);
    this.sessions.set(session.id, session);
    if (isRedisEnabled()) {
      const client = getRedisClient();
      if (client) {
        client
          .set(
            `${getRedisKeyPrefix()}session:${session.id}:meta`,
            JSON.stringify({
              userId: session.ownerUserId,
              tenantId: session.ownerTenantId,
            }),
            'EX',
            SESSION_TTL_SECONDS,
          )
          .catch(() => undefined);
      }
    }
    return session;
  }

  removeAllListeners() {
    this.emitter.removeAllListeners();
  }

  emit(event: string, data: SessionEventData) {
    this.emitter.emit(event, data);
    this.events.push({ event, data });
    if (this.events.length > MAX_REPLAY_EVENTS) {
      this.events.shift();
    }

    const envelope: SessionEventEnvelope = {
      seq: ++this.seq,
      event,
      data,
    };

    // Fail-open Redis fan-out for cross-replica /api/streams/[id]/connections
    if (isRedisEnabled()) {
      const client = getRedisClient();
      if (client) {
        const key = SessionManager.eventsRedisKey(this.id);
        const serialized = JSON.stringify(envelope);
        client
          .pipeline()
          .rpush(key, serialized)
          .ltrim(key, -MAX_REPLAY_EVENTS, -1)
          .expire(key, SESSION_TTL_SECONDS)
          .exec()
          .catch((err) => {
            logger.warn('SessionManager Redis replay write fail-open', {
              sessionId: this.id,
              ...errorFields(err),
            });
          });
        publishChannel(SessionManager.pubsubChannel(this.id), envelope).catch(
          () => undefined,
        );
      }
    }
  }

  emitBlock(block: Block) {
    this.blocks.set(block.id, block);
    this.emit('data', {
      type: 'block',
      block: block,
    });
  }

  getBlock(blockId: string): Block | undefined {
    return this.blocks.get(blockId);
  }

  updateBlock(blockId: string, patch: Operation[]) {
    const block = this.blocks.get(blockId);

    if (block) {
      applyPatch(block, patch);
      this.blocks.set(blockId, block);
      this.emit('data', {
        type: 'updateBlock',
        blockId: blockId,
        patch: patch,
      });
    }
  }

  getAllBlocks() {
    return Array.from(this.blocks.values());
  }

  subscribe(listener: (event: string, data: SessionEventData) => void): () => void {
    if (this.remoteOnly) {
      return this.subscribeRemote(listener);
    }

    const currentEventsLength = this.events.length;

    const handler = (event: string) => (data: SessionEventData) =>
      listener(event, data);
    const dataHandler = handler('data');
    const endHandler = handler('end');
    const errorHandler = handler('error');

    this.emitter.on('data', dataHandler);
    this.emitter.on('end', endHandler);
    this.emitter.on('error', errorHandler);

    for (const { event, data } of this.events.slice(0, currentEventsLength)) {
      listener(event, data);
    }

    return () => {
      this.emitter.off('data', dataHandler);
      this.emitter.off('end', endHandler);
      this.emitter.off('error', errorHandler);
    };
  }

  private subscribeRemote(
    listener: (event: string, data: SessionEventData) => void,
  ): () => void {
    let closed = false;
    let lastDeliveredSeq = 0;
    let replayed = false;
    const bufferedLive: SessionEventEnvelope[] = [];

    const deliver = (env: SessionEventEnvelope) => {
      if (closed) return;
      if (env.seq <= lastDeliveredSeq) return;
      lastDeliveredSeq = env.seq;
      listener(env.event, env.data);
    };

    const unsubscribe = subscribeChannel(
      SessionManager.pubsubChannel(this.id),
      (env: SessionEventEnvelope) => {
        if (!env || typeof env !== 'object' || !env.event) return;
        if (!replayed) {
          bufferedLive.push(env);
        } else {
          deliver(env);
        }
      },
    );

    const client = getRedisClient();
    if (client) {
      client
        .lrange(SessionManager.eventsRedisKey(this.id), 0, -1)
        .then((rawItems) => {
          if (closed) return;
          for (const raw of rawItems) {
            try {
              const env = JSON.parse(raw) as SessionEventEnvelope;
              deliver(env);
            } catch {
              // ignore malformed event
            }
          }
          replayed = true;
          for (const env of bufferedLive) {
            deliver(env);
          }
          bufferedLive.length = 0;
        })
        .catch((err) => {
          logger.warn('SessionManager remote replay fail-open', {
            sessionId: this.id,
            ...errorFields(err),
          });
          replayed = true;
        });
    } else {
      replayed = true;
    }

    return () => {
      closed = true;
      unsubscribe();
    };
  }
}

export default SessionManager;
