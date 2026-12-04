import { visibleVoiceMessages } from './voice-context.js';

export const validSessionId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id);

export const validMessageId = id => typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(id);

export async function readVoiceHistory(query, sessionId, after = -1) {
  const view = await query.observeSession(sessionId, { projectionMode: 'none', signal: AbortSignal.timeout(9000) });
  try {
    return { workspaceDir: view.header.cwd || '', ...visibleVoiceMessages(view.events, after) };
  } finally { view[Symbol.dispose](); }
}

export function latestReply(events, messageId) {
  let latest = null;
  let turn = null;
  for (const event of events) {
    if (event.type === 'turn/start') turn = { reply: null };
    if (event.type === 'assistant/message' && event.surfaceOp === 'append' && turn) {
      const message = event.data.message;
      // Durable assistant content can include tool calls and reasoning alongside visible prose.
      if (messageId && message.id !== messageId) continue;
      const text = message.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim();
      if (text) turn.reply = { lastAssistantText: text, messageId: String(event.seq), sourceMessageId: message.id };
    }
    if (event.type === 'turn/end') {
      if (event.data.reason.kind === 'completed' && turn?.reply) {
        latest = { ...turn.reply, revision: String(event.seq), completedAt: Number(event.time) || Date.parse(event.time) || null };
        if (messageId) return { ...latest, status: 'completed' };
      }
      turn = null;
    }
  }
  return { ...latest, status: turn ? 'running' : 'completed' };
}

