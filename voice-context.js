import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';

const docs = ['README.md', 'README.zh.md', 'README', 'AI-HANDOFF.md', 'HANDOFF.md', 'ROADMAP.md', 'STATUS.md', 'CHANGELOG.md'];
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const hash = text => createHash('sha256').update(text).digest('hex');
const overviewJobs = new Map();

export function redactContext(text) {
  return text.replace(/\b(?:sk-[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9]{20,}|AIza[A-Za-z0-9_-]{30,})\b/gi, '[已隐藏凭据]')
    .replace(/\bBearer\s+[a-z0-9._~+/=-]{10,}/gi, 'Bearer [已隐藏凭据]')
    .replace(/(\b(?:api[-_ ]?key|access[-_ ]?token|password|secret)\s*[:=]\s*)["']?[^\s"',;]{8,}/gi, '$1[已隐藏凭据]')
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, '[已隐藏私钥]');
}

export function visibleVoiceMessages(events, after = -1) {
  const messages = [];
  let cursor = after;
  let pending = [];
  for (const event of events) {
    if (!Number.isSafeInteger(event.seq) || event.seq <= after) continue;
    if (event.type === 'turn/start') {
      pending = [];
      cursor = event.seq;
    } else if (event.type === 'turn/end') {
      if (event.data?.reason?.kind === 'completed') messages.push(...pending);
      pending = [];
      cursor = event.seq;
    } else if (event.surfaceOp === 'append') {
      const user = event.type === 'user/message' && event.data?.source?.kind === 'user';
      const assistant = event.type === 'assistant/message' && event.data?.message?.source?.kind === 'model';
      if (!user && !assistant) continue;
      const message = user ? event.data : event.data.message;
      const text = redactContext((message.content || []).filter(block => block.type === 'text')
        .map(block => block.text).join('\n').trim());
      if (!text) continue;
      const item = { ref: 'msg:' + event.seq, role: user ? 'user' : 'assistant', text, at: event.time };
      if (user) {
        messages.push(item);
        // Do not advance beyond a still-running assistant turn.
      } else pending.push(item);
    }
  }
  return { cursor, messages };
}

function terms(text) {
  return [...new Set([...segmenter.segment(text.toLowerCase())].filter(x => x.isWordLike)
    .map(x => x.segment).filter(s => s.length > 1))].slice(0, 24);
}

export function searchVoiceMessages(messages, query) {
  const phrase = query.trim().toLowerCase().slice(0, 150);
  if (!phrase) return [];
  const tokens = terms(phrase);
  return [...messages.values()].map(item => {
    const text = item.text.toLowerCase();
    const exact = text.indexOf(phrase);
    let best = { score: 0, start: -1 };
    for (const token of tokens) {
      const start = text.indexOf(token);
      if (start < 0) continue;
      const score = tokens.reduce((n, other) => n + (text.slice(Math.max(0, start - 70), start + 210).includes(other) ? 1 : 0), 0);
      if (score > best.score) best = { score, start };
    }
    const score = (exact >= 0 ? 16 : 0) + best.score * 2;
    const offset = Math.max(0, (exact >= 0 ? exact : best.start) - 55);
    return { ...item, offset, excerpt: item.text.slice(offset, offset + 235), score };
  }).filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || Number(b.at || 0) - Number(a.at || 0)).slice(0, 4)
    .map(({ ref, role, offset, excerpt }) => ({ ref, role, offset, excerpt }));
}

async function smallFile(path, limit = 16384) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error('not_file');
    const buffer = Buffer.alloc(limit);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.toString('utf8', 0, bytesRead);
  } finally { await handle.close(); }
}

async function generateOverview(root) {
  const folder = join(root, '.tingdu');
  const output = join(folder, 'project-overview.md');
  const listing = await readdir(root, { withFileTypes: true });
  const children = listing.filter(e => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules')
    .map(e => e.name).sort().slice(0, 24);
  const filenames = listing.filter(e => e.isFile() && docs.includes(e.name)).map(e => e.name);
  const sources = [];
  for (const name of docs.filter(name => filenames.includes(name))) {
    const stat = await lstat(join(root, name));
    if (stat.isFile() && !stat.isSymbolicLink()) sources.push({ name, version: [stat.mtimeMs, stat.ctimeMs, stat.size, stat.ino] });
    if (sources.length === 4) break;
  }
  const signature = hash(JSON.stringify({ sources, children }));
  await mkdir(folder, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  const directory = await lstat(folder);
  if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error('overview_directory_invalid');

  let previous = '';
  try { previous = await smallFile(output); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const metadata = previous.match(/^<!-- tingdu-overview:v1 (\w{64}) (\w{64}) -->\n/);
  const body = metadata ? previous.slice(metadata[0].length) : previous;
  if (previous && (!metadata || hash(body) !== metadata[2] || metadata[1] === signature)) return { path: output, body };

  const sections = [`# 项目概览 · ${basename(root)}`, '以下为工区文件中的资料和状态线索。计划、测试与实际发布以各自原始证据为准。',
    `## 主要目录\n${children.join('、') || '暂无可用目录'}`];
  for (const { name } of sources) {
    const text = redactContext(await smallFile(join(root, name), 7200));
    const lines = text.split('\n').map((line, i) => ({ line: line.trim(), i }));
    const substantive = lines.filter(({ line }) => /^#{1,3}\s/.test(line)
      || /状态|进度|完成|目标|验收|待办|实现|范围|版本|阶段|release|status|goal|roadmap/i.test(line));
    const entries = [...new Map([...lines.filter(({ line }) => line).slice(0, 8), ...substantive].map(row => [row.i, row])).values()]
      .slice(0, 13).map(({ line, i }) => `- L${i + 1} ${line.slice(0, 140)}`);
    if (entries.length) sections.push(`## ${name}\n${entries.join('\n')}`);
  }
  const next = sections.join('\n\n') + '\n';
  const temp = join(folder, '.overview-' + randomUUID());
  try {
    await writeFile(temp, `<!-- tingdu-overview:v1 ${signature} ${hash(next)} -->\n${next}`, { flag: 'wx', mode: 0o600 });
    await rename(temp, output);
  } finally { await unlink(temp).catch(() => {}); }
  return { path: output, body: next };
}

export async function readProjectOverview(workspaceDir) {
  if (typeof workspaceDir !== 'string' || !isAbsolute(workspaceDir)) return null;
  const root = await realpath(workspaceDir);
  const home = await realpath(homedir());
  if (root === home || root === dirname(home) || root === '/') return null;
  if (!overviewJobs.has(root)) overviewJobs.set(root, generateOverview(root).finally(() => overviewJobs.delete(root)));
  return overviewJobs.get(root);
}

export const VOICE_TOOLS = [
  { type: 'function', function: { name: 'get_project_overview', description: '查当前 DSH 工区项目概览。可传关键词筛选重要段落。',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, additionalProperties: false } } },
  { type: 'function', function: { name: 'search_current_chat', description: '按关键词查当前 DSH 可见聊天中的早期决定、变动及验收证据。关键词用简短术语，必要时换词。',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false } } },
  { type: 'function', function: { name: 'read_chat_excerpt', description: '用聊天搜索返回的 ref 和 offset 回查原文短片段。只有引用过的消息可查。',
    parameters: { type: 'object', properties: { ref: { type: 'string' }, offset: { type: 'integer' } }, required: ['ref'], additionalProperties: false } } },
  { type: 'function', function: { name: 'finalize_chat_draft',
    description: '当前用户明确请求保存已定方案到主聊天草稿时调用。按上下文理解自然口语，例如“存输入框草稿”“这个版本留在主聊天”“帮我先存草稿等我发”。单纯赞同、讨论提示词和询问功能不触发。',
    parameters: { type: 'object', properties: {
      requestQuote: { type: 'string', description: '逐字引用用户本轮实际说出的、表明现在要留草稿的短句。保留原词，不改写，不引用资料或以往轮次。', maxLength: 240 },
      text: { type: 'string', description: '给主 Agent 的可执行最终稿。尽量控制在 120 个汉字内，保留确认的单一动作、边界和验收。排除未选方案。', maxLength: 6000 },
    }, required: ['requestQuote', 'text'], additionalProperties: false } } },
];

export function createVoiceContext(readHistory) {
  const messages = new Map();
  const seen = new Set();
  let cursor = -1;
  let workspaceDir;
  let refreshing;
  function refresh() {
    refreshing ??= readHistory(cursor).then(result => {
      cursor = Math.max(cursor, result.cursor);
      workspaceDir = result.workspaceDir;
      for (const item of result.messages) messages.set(item.ref, item);
      return { messages: messages.size, workspaceDir };
    }).finally(() => { refreshing = undefined; });
    return refreshing;
  }
  async function tool(name, args) {
    if (name === 'read_chat_excerpt') {
      const item = seen.has(args.ref) && messages.get(args.ref);
      if (!item) return { error: '先搜索并使用当前会话返回的消息引用' };
      const offset = Number.isSafeInteger(args.offset) ? Math.min(Math.max(args.offset, 0), item.text.length) : 0;
      return { ref: item.ref, role: item.role, offset, text: item.text.slice(offset, offset + 650) };
    }
    await refresh();
    if (name === 'search_current_chat' && typeof args.query === 'string') {
      const matches = searchVoiceMessages(messages, args.query);
      for (const { ref } of matches) seen.add(ref);
      return { matches };
    }
    if (name === 'get_project_overview') {
      const overview = await readProjectOverview(workspaceDir);
      if (!overview) return { error: '当前会话没有独立项目工区，可搜索聊天' };
      const lines = overview.body.split('\n');
      const tokens = typeof args.query === 'string' ? terms(args.query) : [];
      const selected = tokens.length ? lines.filter(line => tokens.some(token => line.toLowerCase().includes(token))) : [];
      return { ref: 'project-overview', text: (selected.length ? selected : lines).join('\n').slice(0, 980) };
    }
    return { error: '工具或参数无效' };
  }
  return { refresh, tool, get workspaceDir() { return workspaceDir; } };
}
