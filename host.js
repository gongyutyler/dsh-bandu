import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createVoiceRuntime } from './voice-runtime.js';
import { latestReply, readVoiceHistory, validSessionId } from './session.js';

export const inject = ['connection', 'sessionQuery'];

async function readJson(file, fallback) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return fallback; }
}

export function apply(ctx) {
  const connection = ctx.get('connection');
  const query = ctx.get('sessionQuery');
  const dataDir = join(homedir(), '.dsh/data/tingdu');
  const controlsFile = join(dataDir, 'voice', 'controls.json');

  ctx.effect(() => {
    let lease;
    let controlsWrite = Promise.resolve();
    const initial = readJson(controlsFile, null).then(async saved => {
      if (saved) return saved;
      const legacy = await readJson(join(dataDir, 'state.json'), {});
      const state = legacy.state ?? legacy;
      return { enabled: !state.paused && !state.muted && state.processingAllowed !== false && state.retentionAllowed !== false,
        volume: Number.isFinite(state.volume) ? Math.max(0, Math.min(1, state.volume)) : 0.9 };
    });
    let settings;
    const ready = initial.then(value => { settings = value; });

    function controls(patch) {
      if (!patch) return controlsWrite.then(() => ready).then(() => ({ ...settings }));
      const next = controlsWrite.catch(() => {}).then(async () => {
        await ready;
        const value = {
          enabled: typeof patch.enabled === 'boolean' ? patch.enabled : settings.enabled,
          volume: Number.isFinite(patch.volume) ? patch.volume : settings.volume,
        };
        const staging = controlsFile + '.' + randomUUID();
        await mkdir(join(dataDir, 'voice'), { recursive: true, mode: 0o700 });
        try {
          await writeFile(staging, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
          await rename(staging, controlsFile);
        } finally { await unlink(staging).catch(() => {}); }
        settings = value;
        if (!value.enabled) lease = undefined;
        return { ...value };
      });
      controlsWrite = next;
      return next;
    }

    const voice = createVoiceRuntime({
      dataDir,
      controls,
      readHistory: (id, after) => readVoiceHistory(query, id, after),
      stopReading: async () => { lease = undefined; },
      async briefLease(action, call, signal) {
        const same = lease?.id === call.id && lease.sessionId === call.sessionId;
        if (action === 'stop') {
          if (same) lease = undefined;
          return { ok: true };
        }
        if (action === 'poll') return { active: same && (await controls()).enabled };
        if (action !== 'start') throw new Error('invalid_request');
        if (!(await controls()).enabled) throw new Error('voice_disabled');
        const pending = { id: call.id, sessionId: call.sessionId };
        lease = pending;
        const view = await query.observeSession(call.sessionId, {
          projectionMode: 'none',
          signal: AbortSignal.any([signal, AbortSignal.timeout(9000)].filter(Boolean)),
        });
        try {
          const reply = latestReply(view.events, call.latest ? undefined : call.messageId);
          if (lease !== pending || signal?.aborted || !(await controls()).enabled) throw new Error('policy_denied');
          if (!reply.lastAssistantText) throw new Error('source_unavailable');
          if (Array.from(reply.lastAssistantText).length > 30000) throw new Error('input_too_large');
          return { text: reply.lastAssistantText, resolvedMessageId: reply.sourceMessageId };
        } finally { view[Symbol.dispose](); }
      },
    });
    const unregister = connection.fetch.register({
      path: '/api/tingdu/voice',
      methods: ['POST'],
      requestBody: 'buffered',
      async fetch(request) {
        if (connection.requestRejection?.(request) !== undefined) return new Response('Forbidden', { status: 403 });
        const sessionId = new URL(request.url).searchParams.get('sessionId');
        if (!validSessionId(sessionId)) return Response.json({ error: 'invalid_request' }, { status: 400 });
        try {
          const body = await request.text();
          if (body.length > 32000) return Response.json({ error: 'invalid_request' }, { status: 413 });
          const result = await voice.action(sessionId, JSON.parse(body));
          return Response.json(result, { headers: { 'cache-control': 'no-store' } });
        } catch (error) {
          const reason = /^[a-z_]{3,45}$/.test(error.message) ? error.message : 'voice_unavailable';
          return Response.json({ error: reason }, { status: 400, headers: { 'cache-control': 'no-store' } });
        }
      },
    });
    return () => {
      voice.dispose();
      if (typeof unregister === 'function') unregister();
    };
  });

  // Existing MP3 records remain replayable without shipping their retired generation engines.
  ctx.effect(() => connection.fetch.register({
    path: '/api/tingdu/panel',
    methods: ['GET'],
    async fetch(request) {
      if (connection.requestRejection?.(request) !== undefined) return new Response('Forbidden', { status: 403 });
      const target = new URL(request.url).searchParams.get('target');
      const match = /^\/audio\/([a-f0-9-]{36})\.mp3$/i.exec(target ?? '');
      if (!match) return new Response('Not Found', { status: 404 });
      try {
        const audio = await readFile(join(dataDir, 'audio', match[1] + '.mp3'));
        return new Response(audio, { headers: { 'content-type': 'audio/mpeg', 'cache-control': 'no-store' } });
      } catch (error) {
        return new Response('Audio unavailable', { status: error.code === 'ENOENT' ? 404 : 503 });
      }
    },
  }));
}
