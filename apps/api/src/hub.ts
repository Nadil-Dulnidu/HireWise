import { randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { setTimeout as pause } from 'node:timers/promises';
import express, { type Request, type Response } from 'express';
import { createClient } from 'redis';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import { config } from './config.js';
import { logger, required, staff, type Authenticate, type Identity } from './core.js';

const endpoint = '/hubs/notifications';
const channel = 'hirewise:notifications:events';
const separator = '\x1e';
const ttl = 120;
const limit = 32 * 1024;
const ping = `${JSON.stringify({ type: 6 })}${separator}`;
const key = (token: string) => `hirewise:hub:session:${token}`;
const queue = (token: string) => `${key(token)}:frames`;
const groupSet = (token: string) => `${key(token)}:groups`;
const groupKey = (group: string) => `hirewise:hub:group:${group}`;
const authToken = (request: IncomingMessage, url: URL) =>
  request.headers.authorization?.match(/^Bearer\s+(\S+)$/i)?.[1] ??
  url.searchParams.get('access_token') ??
  undefined;
const hubUrl = (request: IncomingMessage) => new URL(request.url ?? '/', 'http://localhost');
const personalGroup = (identity: Identity) => `user_${identity.subject}`;
const frame = (value: object) => `${JSON.stringify(value)}${separator}`;
const hubMessage = z.object({
  type: z.number().int(),
  target: z.string().optional(),
  arguments: z.array(z.unknown()).optional(),
  invocationId: z.string().optional(),
});
const handshake = z.object({ protocol: z.literal('json'), version: z.literal(1) });

const selectTransport = `
  if redis.call('HGET', KEYS[1], 'subject') ~= ARGV[1] then return 0 end
  local current = redis.call('HGET', KEYS[1], 'transport')
  if current == ARGV[2] and ARGV[2] ~= 'WebSockets' then
    redis.call('EXPIRE', KEYS[1], ARGV[3]); return 2
  end
  if current then return 0 end
  redis.call('HSET', KEYS[1], 'transport', ARGV[2])
  redis.call('EXPIRE', KEYS[1], ARGV[3]); return 1
`;

const queueFrame = `
  if redis.call('EXISTS', KEYS[1]) == 0 then return end
  if ARGV[3] ~= '' and redis.call('SISMEMBER', KEYS[3], ARGV[3]) == 0 then return end
  redis.call('RPUSH', KEYS[2], ARGV[1]); redis.call('LTRIM', KEYS[2], -100, -1)
  redis.call('EXPIRE', KEYS[2], ARGV[2]); return 1
`;

type SocketState = {
  socket: WebSocket;
  identity: Identity;
  groups: Set<string>;
  ready: boolean;
  lastSeen: number;
};
type GroupEdit = (group: string, join: boolean) => Promise<unknown> | void;
type SendFrame = (payload: string) => Promise<unknown> | void;

async function consumeFrames(
  data: string,
  identity: Identity,
  isReady: () => boolean,
  markReady: () => Promise<unknown> | void,
  editGroup: GroupEdit,
  send: SendFrame,
  close: () => Promise<unknown> | void,
) {
  if (!data.endsWith(separator)) throw new Error('Incomplete SignalR frame');
  for (const raw of data.slice(0, -1).split(separator)) {
    const message: unknown = JSON.parse(raw);
    if (!isReady()) {
      if (!handshake.safeParse(message).success) {
        await send(frame({ error: 'Only SignalR JSON protocol version 1 is supported.' }));
        await close();
        return;
      }
      await send(frame({}));
      await markReady();
      await editGroup(personalGroup(identity), true);
      continue;
    }
    const parsed = hubMessage.parse(message);
    if (parsed.type === 7) return close();
    if (parsed.type !== 1) continue;
    const argument = parsed.arguments?.[0];
    let error: string | undefined;
    switch (parsed.target?.toLowerCase()) {
      case 'joinusergroup':
        if (argument === identity.subject) await editGroup(personalGroup(identity), true);
        else error = 'Access to this user group is forbidden.';
        break;
      case 'joincompanygroup':
      case 'leavecompanygroup':
        if (
          typeof argument === 'string' &&
          argument === identity.companyId &&
          staff.some((role) => role === identity.role)
        ) {
          await editGroup(`company_${argument}`, parsed.target.toLowerCase() === 'joincompanygroup');
        } else error = 'Access to this company group is forbidden.';
        break;
      default:
        error = 'Unknown hub method.';
    }
    if (parsed.invocationId !== undefined)
      await send(frame({ type: 3, invocationId: parsed.invocationId, error }));
  }
}

export async function createHub(
  redisUrl: string,
  authenticate: Authenticate,
  allowedOrigin: (origin?: string) => boolean,
) {
  const redis = createClient({
    url: redisUrl,
    socket: { connectTimeout: 5000, reconnectStrategy: (retries) => Math.min(100 * 2 ** retries, 3000) },
    disableOfflineQueue: true,
  });
  const subscriber = redis.duplicate();
  for (const client of [redis, subscriber]) client.on('error', () => logger.warn('Redis connection failed'));
  const clients = [redis, subscriber];
  const connectTimeout = setTimeout(() => {
    for (const client of clients) if (client.isOpen && !client.isReady) client.destroy();
  }, 8000);
  try {
    await Promise.all(clients.map((client) => client.connect()));
  } catch (error) {
    for (const client of clients) if (client.isOpen) client.destroy();
    throw error;
  } finally {
    clearTimeout(connectTimeout);
  }

  const sockets = new Set<SocketState>();
  const wss = new WebSocketServer({ noServer: true, maxPayload: limit, perMessageDeflate: false });
  await subscriber.subscribe(channel, (message) => {
    const { group, payload } = JSON.parse(message) as { group: string; payload: string };
    for (const state of sockets) {
      if (state.ready && state.socket.readyState === WebSocket.OPEN && state.groups.has(group)) {
        if (state.socket.bufferedAmount > limit * 8) state.socket.close(1008, 'Client is too slow');
        else state.socket.send(payload);
      }
    }
  });

  const router = express.Router();
  router.use(endpoint, async (req, res, next) => {
    const identity = await authenticate(authToken(req, hubUrl(req)));
    if (!identity) return res.sendStatus(401);
    if (identity.user?.isDeleted || identity.user?.status === 'INACTIVE') return res.sendStatus(403);
    req.identity = identity;
    next();
  });

  router.post(`${endpoint}/negotiate`, async (req, res) => {
    const identity = required(req.identity);
    const version = Number(req.query.negotiateVersion ?? 0) >= 1 ? 1 : 0;
    const connectionId = randomUUID();
    const token = version === 1 ? randomBytes(32).toString('base64url') : connectionId;
    await redis
      .multi()
      .hSet(key(token), { subject: identity.subject, id: connectionId })
      .expire(key(token), ttl)
      .exec();
    res.json({
      negotiateVersion: version,
      connectionId,
      ...(version ? { connectionToken: token } : {}),
      availableTransports: ['WebSockets', 'ServerSentEvents', 'LongPolling'].map((transport) => ({
        transport,
        transferFormats: ['Text'],
      })),
    });
  });

  function attach(server: Server) {
    server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      const url = hubUrl(request);
      if (url.pathname !== endpoint) return socket.destroy();
      function reject(status: 401 | 403 | 404 | 503) {
        const messages = {
          401: 'Unauthorized',
          403: 'Forbidden',
          404: 'Not Found',
          503: 'Service Unavailable',
        };
        socket.end(
          `HTTP/1.1 ${status} ${messages[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
        );
      }
      void (async () => {
        if (!allowedOrigin(request.headers.origin)) return reject(403);
        const identity = await authenticate(authToken(request, url));
        if (!identity) return reject(401);
        if (identity.user?.isDeleted || identity.user?.status === 'INACTIVE') return reject(403);
        const token = url.searchParams.get('id');
        if (
          !token ||
          !validToken(token) ||
          (await redis.eval(selectTransport, {
            keys: [key(token)],
            arguments: [identity.subject, 'WebSockets', String(ttl)],
          })) !== 1
        )
          return reject(404);
        wss.handleUpgrade(request, socket, head, (connection) => {
          const state = {
            socket: connection,
            identity,
            groups: new Set<string>(),
            ready: false,
            lastSeen: Date.now(),
          };
          sockets.add(state);
          let pending = Promise.resolve();
          const helloTimeout = setTimeout(() => {
            if (!state.ready) connection.close(1008, 'Handshake required');
          }, 15000);
          const edit: GroupEdit = (group, join) => {
            if (join) state.groups.add(group);
            else state.groups.delete(group);
          };
          connection.on('message', (data, binary) => {
            if (binary) return connection.close(1003, 'JSON protocol requires text messages');
            state.lastSeen = Date.now();
            pending = pending
              .then(async () => {
                if (connection.readyState !== WebSocket.OPEN) return;
                await consumeFrames(
                  data.toString(),
                  identity,
                  () => state.ready,
                  () => {
                    state.ready = true;
                  },
                  edit,
                  (payload) => {
                    connection.send(payload);
                  },
                  () => {
                    connection.close(1000);
                  },
                );
              })
              .catch(() => {
                connection.close(1007, 'Invalid SignalR message');
              });
          });
          connection.on('close', () => {
            clearTimeout(helloTimeout);
            sockets.delete(state);
          });
          connection.on('error', () => connection.terminate());
        });
      })().catch(() => reject(503));
    });
  }

  const ticker = setInterval(() => {
    for (const state of sockets) {
      if (Date.now() - state.lastSeen > 45000) state.socket.close(1001, 'Keepalive timeout');
      else if (state.ready && state.socket.readyState === WebSocket.OPEN) state.socket.send(ping);
    }
  }, 15000);
  ticker.unref();

  function validToken(token: string) {
    return /^[\w-]{32,64}$/.test(token);
  }
  function fallbackToken(req: Request) {
    return typeof req.query.id === 'string' && validToken(req.query.id) ? req.query.id : null;
  }

  async function owns(token: string, identity: Identity) {
    const [subject, transport] = await redis.hmGet(key(token), ['subject', 'transport']);
    return subject === identity.subject && (transport === 'ServerSentEvents' || transport === 'LongPolling');
  }

  async function editGroup(token: string, group: string, join: boolean) {
    if (join) {
      await redis
        .multi()
        .sAdd(groupSet(token), group)
        .expire(groupSet(token), ttl)
        .zAdd(groupKey(group), { score: Date.now() + ttl * 1000, value: token })
        .expire(groupKey(group), ttl)
        .exec();
    } else await redis.multi().sRem(groupSet(token), group).zRem(groupKey(group), token).exec();
  }

  async function refresh(token: string) {
    const groups = await redis.sMembers(groupSet(token));
    const batch = redis.multi().expire(key(token), ttl).expire(groupSet(token), ttl);
    for (const group of groups)
      batch
        .zAdd(groupKey(group), { score: Date.now() + ttl * 1000, value: token }, { condition: 'XX' })
        .expire(groupKey(group), ttl);
    await batch.exec();
  }

  async function remove(token: string) {
    const groups = await redis.sMembers(groupSet(token));
    const batch = redis.multi().del([key(token), queue(token), groupSet(token)]);
    for (const group of groups) batch.zRem(groupKey(group), token);
    await batch.exec();
  }

  async function enqueue(token: string, message: string, group = '') {
    await redis.eval(queueFrame, {
      keys: [key(token), queue(token), groupSet(token)],
      arguments: [message, String(ttl), group],
    });
  }

  async function waitForFrames(token: string, res: Response, until: number, poll?: string) {
    const pollKey = `${key(token)}:poll`;
    while (!res.destroyed && Date.now() < until) {
      if (!(await redis.exists(key(token))) || (poll && (await redis.get(pollKey)) !== poll)) return null;
      const messages = await redis.lPopCount(queue(token), 25);
      if (messages?.length) return messages;
      await pause(250);
    }
    return [];
  }

  router.get(endpoint, async (req, res) => {
    const token = fallbackToken(req);
    if (!token) return res.sendStatus(400);
    const identity = required(req.identity);
    const sse =
      req.accepts('text/event-stream') === 'text/event-stream' &&
      req.get('Accept')?.includes('text/event-stream');
    const state = await redis.eval(selectTransport, {
      keys: [key(token)],
      arguments: [identity.subject, sse ? 'ServerSentEvents' : 'LongPolling', String(ttl)],
    });
    if (!state) return res.sendStatus(404);
    res.set({ 'Cache-Control': 'no-cache, no-store', 'X-Accel-Buffering': 'no' });
    if (!sse) {
      res.type('application/octet-stream');
      if (state === 1) return res.status(200).end();
      const poll = randomUUID();
      await redis.set(`${key(token)}:poll`, poll, { EX: 30 });
      await refresh(token);
      const messages = await waitForFrames(token, res, Date.now() + 12000, poll);
      if (!res.destroyed)
        return messages
          ? res.status(200).send(Buffer.from(messages.length ? messages.join('') : ping))
          : res.sendStatus(204);
      return;
    }
    if (state !== 1) return res.sendStatus(409);
    res.type('text/event-stream').flushHeaders();
    res.write(':\n\n');
    try {
      while (!res.destroyed) {
        await refresh(token);
        const messages = await waitForFrames(token, res, Date.now() + 12000);
        if (!messages || res.destroyed) break;
        for (const payload of messages.length ? messages : [ping]) {
          if (!res.write(`data: ${payload}\n\n`))
            await new Promise<void>((resolve) => {
              const finish = () => {
                res.off('drain', finish);
                res.off('close', finish);
                resolve();
              };
              res.once('drain', finish);
              res.once('close', finish);
            });
        }
      }
    } finally {
      await remove(token);
      if (!res.destroyed) res.end();
    }
  });

  router.post(endpoint, express.text({ type: () => true, limit }), async (req, res) => {
    const token = fallbackToken(req);
    if (!token) return res.sendStatus(400);
    const identity = required(req.identity);
    if (!(await owns(token, identity))) return res.sendStatus(404);
    await refresh(token);
    let ready = (await redis.hGet(key(token), 'ready')) === '1';
    try {
      await consumeFrames(
        req.body ?? '',
        identity,
        () => ready,
        async () => {
          ready = true;
          await redis.hSet(key(token), 'ready', '1');
        },
        (group, join) => editGroup(token, group, join),
        (payload) => enqueue(token, payload),
        () => remove(token),
      );
    } catch {
      return res.sendStatus(400);
    }
    return res.status(200).end();
  });

  router.delete(endpoint, async (req, res) => {
    const token = fallbackToken(req);
    if (!token) return res.sendStatus(400);
    if (!(await owns(token, required(req.identity)))) return res.sendStatus(404);
    await remove(token);
    return res.sendStatus(202);
  });

  async function publish(group: string, target: string, data: unknown) {
    const payload = frame({ type: 1, target, arguments: [data] });
    if (Buffer.byteLength(payload) > limit) return;
    try {
      await redis.publish(channel, JSON.stringify({ group, payload }));
      const set = groupKey(group);
      await redis.zRemRangeByScore(set, 0, Date.now());
      const tokens = await redis.zRange(set, 0, -1);
      await Promise.all(tokens.map((token) => enqueue(token, payload, group)));
    } catch {
      logger.warn({ target }, 'Realtime notification delivery failed');
    }
  }

  return {
    router,
    attach,
    publish,
    redis,
    close: async () => {
      clearInterval(ticker);
      for (const state of sockets) state.socket.terminate();
      wss.close();
      await Promise.allSettled([subscriber.quit(), redis.quit()]);
    },
  };
}
