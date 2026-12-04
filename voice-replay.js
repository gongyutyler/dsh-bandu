import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const MAX_BYTES = 2_880_000;
const MAX_TEXT = 6000;
const UUID = /^[a-f0-9-]{36}$/i;

export function replayFile(root, { sessionId, messageId, model, voice, text }) {
  const key = createHash('sha256').update(JSON.stringify([sessionId, messageId, model, voice, text])).digest('hex');
  return join(root, key + '.pcm');
}

export async function readReplay(file) {
  let input;
  try {
    input = await open(file, 'r');
    const { size } = await input.stat();
    if (size <= 4 || size > MAX_BYTES + MAX_TEXT * 4 + 4) return null;
    const bytes = await input.readFile();
    const textLength = bytes.readUInt32LE(0);
    const pcm = bytes.subarray(4 + textLength);
    if (textLength > MAX_TEXT * 4 || pcm.length < 2 || pcm.length > MAX_BYTES || pcm.length % 2) return null;
    return { pcm: pcm.toString('base64'), text: bytes.subarray(4, 4 + textLength).toString() };
  } catch { return null; }
  finally { await input?.close(); }
}

export function collectReplay(call, pcm) {
  if (!call.replayChunks) return;
  const bytes = Buffer.from(pcm, 'base64');
  if (!bytes.length || bytes.length % 2 || call.replayBytes + bytes.length > MAX_BYTES) {
    call.replayChunks = null;
    return;
  }
  call.replayBytes += bytes.length;
  call.replayChunks.push(bytes);
}

export async function saveReplay(root, file, chunks, transcript) {
  if (!chunks?.length) return;
  const text = Buffer.from((transcript ?? '').slice(0, MAX_TEXT));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(text.length);
  const staging = file + '.' + randomUUID() + '.tmp';
  await mkdir(root, { recursive: true, mode: 0o700 });
  try {
    await writeFile(staging, Buffer.concat([header, text, ...chunks]), { flag: 'wx', mode: 0o600 });
    await rename(staging, file);
  } finally { await unlink(staging).catch(() => {}); }

}

// The old player put the original text and selected reply ID in the indexed script's task.
export function legacyReplay(state, sessionId, messageId, text) {
  const match = Object.values(state.audioRecords ?? {}).filter(audio => {
    const script = state.scripts?.[audio.scriptId];
    const snapshot = state.tasks?.[script?.taskId]?.snapshot;
    return UUID.test(audio.audioId ?? '') && script?.conversationId === sessionId
      && (!snapshot?.selectedMessageId || snapshot.selectedMessageId === messageId) && snapshot?.text?.trim() === text.trim();
  }).sort((a, b) => (b.at ?? state.scripts[b.scriptId].at ?? 0) - (a.at ?? state.scripts[a.scriptId].at ?? 0))[0];
  if (!match) return null;
  const subtitles = Array.isArray(match.subtitles) ? match.subtitles.filter(cue => typeof cue?.text === 'string'
    && Number.isFinite(cue.start) && Number.isFinite(cue.end) && cue.end > cue.start) : undefined;
  return { audioId: match.audioId, text: state.scripts[match.scriptId].brief, subtitles };
}
