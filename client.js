window.__ModuleLoader__.load({
  id: 'dsh-bandu',
  factory(require) {
    const { createElement: h, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } = require('react');
    const voiceReasons = {
      configuration_required: '请先保存一个可用的实时语音连接。',
      configuration_invalid: '请检查连接名称、API Key 和该服务商所需的字段。',
      connection_limit: '最多保存 10 个语音连接。',
      voice_disabled: '伴读已关闭，可在右侧栏一键开启。',
      source_unavailable: '当前会话还没有可播报的完整回复。',
      provider_connection_failed: '语音连接失败，请检查 API Key 和模型权限。',
      provider_response_failed: '语音服务未能完成回复，请重新开启对讲。',
      provider_disconnected: '语音连接已断开。',
      provider_timeout: '语音连接超时。',
      provider_error: '语音服务拒绝了请求，请检查模型权限。',
      provider_tool_failed: '查阅资料时连接中断。',
      mic_unavailable: '当前 DSH 窗口无法开启麦克风。',
      audio_unavailable: '当前 DSH 窗口无法播放音频。',
      mic_denied: '无法开启麦克风。请检查 macOS「隐私与安全性 → 麦克风」中的 DeepSeek Harness 权限。',
      mic_missing: '没有可用的麦克风。请检查当前的音频输入设备。',
      voice_in_use: '已有一个伴读对讲正在进行。',
      foreground_lost: '对讲面板离开前台，已结束会话。',
      context_unavailable: '部分项目或聊天资料暂不可读。',
      history_write_failed: '本轮转写或草稿暂未保存。',
      draft_incomplete: '最终草稿没有完整生成，可以继续提要求或手动采用建议。',
      tool_budget: '本轮查阅达到上限，可以继续追问。',
      audio_backpressure: '音频发送积压，已结束本次对讲。',
      stopped: '对讲已结束。',
      replay_offline: '正在播放本地音频，实时对话暂不可用。',
    };

    function voiceRequest(sessionId, action, fields = {}, options = {}) {
      const { signal, keepalive } = options;
      return fetch('api/tingdu/voice?sessionId=' + encodeURIComponent(sessionId), {
        method: 'POST', headers: { 'content-type': 'application/json' }, signal, keepalive,
        body: JSON.stringify({ action, ...fields }),
      }).then(async response => {
        const result = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(result.error || 'voice_unavailable');
        return result;
      });
    }

    let preferredVolume = 0.9;
    const localPreviews = new Set();
    const controlChannel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('dsh-tingdu-voice-controls') : null;
    function applyControls({ volume, stop }) {
      if (typeof volume === 'number') {
        preferredVolume = volume;
        quickCall?.output?.setVolume(volume);
        for (const preview of localPreviews) preview.volume(volume);
      }
      if (stop) {
        void stopQuick();
        for (const preview of localPreviews) preview.stop();
      }
    }
    controlChannel?.addEventListener('message', event => applyControls(event.data));
    function broadcastControls(settings) {
      applyControls(settings);
      controlChannel?.postMessage(settings);
    }

    function createVoiceAudio(context) {
      const gain = context.createGain();
      gain.gain.value = preferredVolume;
      gain.connect(context.destination);
      const sources = new Map();
      let nextAt = 0;
      let duration = 0;
      let played = 0;
      function playBuffer(sound) {
        const source = context.createBufferSource();
        source.buffer = sound;
        source.connect(gain);
        const now = context.currentTime;
        if (nextAt < now) nextAt = now + 0.025;
        const clip = { start: nextAt, offset: duration, duration: sound.duration };
        sources.set(source, clip);
        source.onended = () => {
          if (sources.delete(source)) played = Math.max(played, clip.offset + clip.duration);
          source.disconnect();
        };
        source.start(clip.start);
        nextAt += clip.duration;
        duration += clip.duration;
      }
      return {
        setVolume(value) { gain.gain.value = value; },
        interrupt() {
          for (const source of sources.keys()) source.stop();
          sources.clear();
          nextAt = 0;
          duration = 0;
          played = 0;
        },
        remainingMs() { return Math.max(0, (nextAt - context.currentTime) * 1000); },
        duration() { return duration; },
        position() {
          const now = context.currentTime;
          let position = played;
          for (const clip of sources.values()) {
            if (now < clip.start) break;
            position = Math.max(position, clip.offset + Math.min(now - clip.start, clip.duration));
          }
          return position;
        },
        playBuffer,
        play(pcm) {
          const raw = atob(pcm);
          if (raw.length < 2) return;
          const sound = context.createBuffer(1, Math.floor(raw.length / 2), 24000);
          const samples = sound.getChannelData(0);
          for (let i = 0; i < samples.length; i++) {
            const unsigned = raw.charCodeAt(i * 2) | (raw.charCodeAt(i * 2 + 1) << 8);
            samples[i] = ((unsigned << 16) >> 16) / 32768;
          }
          playBuffer(sound);
        },
      };
    }

    function subtitleLines(text) {
      const sentences = text.match(/[^。！？!?；;\n]+[。！？!?；;]*|[。！？!?；;]+/gu) ?? [];
      const lines = [];
      for (const sentence of sentences) {
        const letters = Array.from(sentence.trim());
        while (letters.length > 34) {
          const split = letters.slice(0, 34).findLastIndex(letter => /[，、：,\s]/u.test(letter));
          lines.push(letters.splice(0, split >= 14 ? split + 1 : 34).join('').trim());
        }
        if (letters.length) lines.push(letters.join('').trim());
      }
      let total = 0;
      const cues = lines.filter(Boolean).map(text => {
        const start = total;
        for (const letter of text) {
          if (/\s/u.test(letter)) continue;
          total += /[a-zA-Z]/u.test(letter) ? 0.35 : /[。！？!?；;，、,]/u.test(letter) ? 0.75 : 1;
        }
        return { start, text };
      });
      return { cues, weight: total };
    }

    function createSubtitleTrack(output, timings = []) {
      let text = '';
      let { cues, weight } = subtitleLines(text);
      let finished = false;
      let lastCue;
      let lastCaption;
      let lastSpoken;
      let lastOffset = 0;
      return {
        text(fragment, replace = false) {
          const value = (replace ? fragment : text + fragment).slice(0, 12000);
          if (value === text) return;
          text = value;
          ({ cues, weight } = subtitleLines(text));
        },
        finish() { finished = true; },
        current() {
          const position = output.position();
          if (position <= 0) return null;
          let cue, spoken;
          if (timings.length) {
            cue = timings.find(item => item.start <= position && position < item.end);
            spoken = cue?.parts?.findLastIndex(part => part.start <= position);
          } else if (weight && output.duration() > 0) {
            // Before the stream ends, use a speaking-rate estimate so newly received text
            // cannot jump ahead of audio that is still in the queue.
            const duration = finished ? output.duration() : Math.max(output.duration(), weight / 4.8);
            lastOffset = Math.min(weight, Math.max(lastOffset, position * weight / duration));
            cue = cues.findLast(item => item.start <= lastOffset);
          }
          if (!cue) return null;
          if (cue !== lastCue || spoken !== lastSpoken) {
            lastCue = cue;
            lastSpoken = spoken;
            lastCaption = cue.parts?.length ? { text: cue.text, parts: cue.parts.map(part => part.text), spoken } : { text: cue.text };
          }
          return lastCaption;
        },
      };
    }

    function captureVoice(call, send, onFailure) {
      const context = call.context;
      const source = context.createMediaStreamSource(call.stream);
      const work = context.createScriptProcessor(2048, 1, 1);
      const silence = context.createGain();
      silence.gain.value = 0;
      source.connect(work);
      work.connect(silence);
      silence.connect(context.destination);
      let pending = [];
      let transmitting = false;
      let phase = 0;
      let summed = 0;
      let count = 0;
      async function flush() {
        if (call.abort.signal.aborted || transmitting || pending.length < 1600) return;
        transmitting = true;
        try {
          const samples = pending.splice(0, 3200);
          const bytes = new Uint8Array(samples.length * 2);
          const view = new DataView(bytes.buffer);
          samples.forEach((sample, i) => view.setInt16(i * 2, sample, true));
          await send(btoa(String.fromCharCode(...bytes)));
        } catch (error) { if (!call.abort.signal.aborted) onFailure(error.message); }
        finally { transmitting = false; }
      }
      work.onaudioprocess = ({ inputBuffer }) => {
        if (call.abort.signal.aborted) return;
        const samples = inputBuffer.getChannelData(0);
        for (const sample of samples) {
          summed += sample;
          count += 1;
          phase += 16000;
          if (phase < context.sampleRate) continue;
          phase -= context.sampleRate;
          pending.push(Math.round(Math.max(-1, Math.min(1, summed / count)) * 32767));
          summed = 0;
          count = 0;
        }
        if (pending.length > 9600) onFailure('audio_backpressure');
        else void flush();
      };
      call.disconnect = () => { work.onaudioprocess = null; source.disconnect(); work.disconnect(); silence.disconnect(); pending = []; };
    }

    const composerDrafts = new Map();
    const composerListeners = new Set();
    function watchComposerDraft(listener) {
      composerListeners.add(listener);
      return () => composerListeners.delete(listener);
    }
    function setComposerDraft(sessionId, draft) {
      composerDrafts.delete(sessionId);
      if (draft) composerDrafts.set(sessionId, draft);
      if (composerDrafts.size > 16) composerDrafts.delete(composerDrafts.keys().next().value);
      composerListeners.forEach(listener => listener());
    }
    function offerComposerDraft(sessionId, text, { auto = false, id, final = false, manual = false, at = Date.now() } = {}) {
      text = text?.trim();
      if (!text || text.length > 6000) return;
      const previous = composerDrafts.get(sessionId);
      if (id && id === previous?.id && !manual) return;
      if (!final && !manual && (previous?.text === text || previous?.final && previous.state === 'ready')) return;
      setComposerDraft(sessionId, { text, id, final, at, state: auto ? 'auto' : 'ready' });
    }

    function ComposerDraft({ sessionId, useInput, inputActions, currentSession }) {
      const input = useInput(state => state);
      const draft = useSyncExternalStore(watchComposerDraft, () => composerDrafts.get(sessionId));
      const mounting = useRef(null);
      const hasDraft = Boolean(input.draft || input.attachmentIds?.length || input.occurrences?.length || input.claim);
      const canAppend = input.phase === 'plain' && !input.claim && !input.occurrences?.length && !input.attachmentIds?.length;
      const ready = draft?.state === 'ready';
      function insert(allowAppend) {
        if (document.hidden || currentSession() !== sessionId || composerDrafts.get(sessionId) !== draft
            || !draft || !canAppend || (hasDraft && !allowAppend) || (typeof inputActions?.insertText !== 'function')) return false;
        const position = inputActions.captureInsertion?.();
        if (!position || position.draftRev !== input.draftRev) return false;
        const end = input.draft.length;
        const text = end ? '\n\n' + draft.text : draft.text;
        if (inputActions.insertText(text, { start: end, end, draftRev: input.draftRev }) !== true) return false;
        setComposerDraft(sessionId, { ...draft, state: 'inserted' });
        return true;
      }
      useLayoutEffect(() => {
        if (draft?.state !== 'auto') return;
        if (!insert(false) && composerDrafts.get(sessionId) === draft) setComposerDraft(sessionId, { ...draft, state: 'ready' });
      }, [draft, sessionId]);
      useEffect(() => {
        if (!ready || hasDraft || !canAppend) return;
        function acceptTab(event) {
          if (event.key !== 'Tab' || event.defaultPrevented || event.isComposing || event.repeat
              || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
              || !event.target?.matches?.('[data-composer-input][contenteditable="true"]')) return;
          // The slot and editor are rendered in the same composer. Keep other inputs' Tab behavior.
          const editors = document.querySelectorAll('[data-composer-input][contenteditable="true"]');
          if (editors.length !== 1 || !mounting.current?.isConnected || !insert(false)) return;
          event.preventDefault();
          event.stopImmediatePropagation();
        }
        document.addEventListener('keydown', acceptTab, true);
        return () => document.removeEventListener('keydown', acceptTab, true);
      }, [draft, input, sessionId]);
      useEffect(() => {
        if (draft?.state !== 'inserted') return;
        const timer = setTimeout(() => {
          if (composerDrafts.get(sessionId) === draft) setComposerDraft(sessionId, { ...draft, state: 'dismissed' });
        }, 5000);
        return () => clearTimeout(timer);
      }, [draft, sessionId]);
      if (!draft) return null;
      if (draft.state === 'inserted') return h('span', { role: 'status', style: { fontSize: 12 } }, '伴读草稿已填入');
      if (!ready) return null;
      if (!canAppend) return h('span', { role: 'status', style: { fontSize: 12 } }, '伴读草稿待填入');
      return h('button', { ref: mounting, type: 'button', onClick: () => insert(true),
        'data-tingdu-compose': '', title: hasDraft ? '将伴读草稿追加到已有内容之后' : '填到当前输入框，或在输入框按 Tab',
        style: { background: 'transparent', color: 'inherit', border: 0, padding: '2px 5px', font: 'inherit',
          fontSize: 12, cursor: 'pointer', whiteSpace: 'nowrap' },
      }, hasDraft ? '追加伴读草稿' : '填入伴读草稿 · Tab');
    }

    const listeners = new Set();
    const observe = listener => { listeners.add(listener); return () => listeners.delete(listener); };
    const draftWrites = new Map();
    let hoveredSpeaker = null;
    function setHoveredSpeaker(anchor) {
      if (hoveredSpeaker === anchor) return;
      hoveredSpeaker = anchor;
      listeners.forEach(listener => listener());
    }
    const voiceLabels = {
      preparing: '正在连接语音服务', opening_mic: '正在开启麦克风', playing: '正在播报', ready: '播报完毕', listening: '正在听',
      thinking: '正在回答', searching: '正在查资料', drafting: '正在整理草稿',
    };
    const buttonStyle = { border: '1px solid color-mix(in srgb, currentColor 15%, transparent)', borderRadius: 6,
      padding: '6px 10px', background: 'transparent', color: 'inherit', font: 'inherit', cursor: 'pointer' };

    function VoicePanel({ scope, visible, manageConnections = true, autoMic = true, copyDraft }) {
      const sessionId = scope?.sessionId;
      const controlSession = sessionId ?? 'tingdu-global';
      const job = useSyncExternalStore(observe, () => quickJob?.sessionId === sessionId ? quickJob : null);
      const offered = useSyncExternalStore(watchComposerDraft, () => composerDrafts.get(sessionId));
      const [panel, setPanel] = useState(null);
      const [settings, setSettings] = useState(false);
      const [edit, setEdit] = useState(null);
      const [message, setMessage] = useState('');
      const [busy, setBusy] = useState(false);
      const [controlBusy, setControlBusy] = useState(false);
      const [draftEdit, setDraftEdit] = useState(null);
      const pendingDraft = useRef(null);
      const preview = useRef(null);
      const volumeTimer = useRef(null);
      useEffect(() => {
        if (!visible) return;
        const request = new AbortController();
        setPanel(null);
        setMessage('');
        setEdit(null);
        void voiceRequest(controlSession, 'panel_status', {}, { signal: request.signal }).then(result => {
          if (request.signal.aborted) return;
          setPanel({ ...result, scopeId: sessionId });
          applyControls(result.controls);
          setSettings(!result.connections.some(item => item.configured));
        }).catch(() => {
          if (!request.signal.aborted) setMessage('无法读取伴读设置');
        });
        const sync = event => {
          const change = event.data;
          if (typeof change.enabled === 'boolean' || typeof change.volume === 'number')
            setPanel(old => old && { ...old, controls: { ...old.controls,
              ...(typeof change.enabled === 'boolean' ? { enabled: change.enabled } : {}),
              ...(typeof change.volume === 'number' ? { volume: change.volume } : {}),
            } });
        };
        controlChannel?.addEventListener('message', sync);
        return () => {
          request.abort();
          if (pendingDraft.current?.sessionId === sessionId) void saveDraft(pendingDraft.current);
          controlChannel?.removeEventListener('message', sync);
          if (quickCall?.sessionId === sessionId && (quickCall.latest || !quickCall.messageId)) void stopQuick();
          preview.current?.stop();
        };
      }, [sessionId, visible]);

      const running = Boolean(job && job.status !== 'failed');
      const enabled = panel?.controls.enabled;
      const bailian = panel?.providers.find(provider => provider.id === 'bailian');
      async function changeConnection(action, fields, notice) {
        setBusy(true);
        try {
          const result = await voiceRequest(controlSession, action, fields);
          setPanel(old => ({ ...old, ...result }));
          if (result.savedId) setEdit(null);
          setMessage(notice);
        } catch (error) { setMessage(voiceReasons[error.message] ?? '连接设置保存失败'); }
        finally { setBusy(false); }
      }
      function testFields() {
        const { id, name, provider, workspaceId, region, voice, apiKey } = edit;
        return { connectionId: id, name, provider, workspaceId: workspaceId?.trim() ?? '', region, voice, apiKey: apiKey.trim() };
      }
      async function test(speak) {
        if (!edit || running || busy) return;
        setBusy(true);
        setMessage(speak ? '正在准备试听' : '正在测试连接');
        let player;
        try {
          if (speak) {
            preview.current?.stop();
            const context = new AudioContext();
            const output = createVoiceAudio(context);
            player = { output, volume: output.setVolume, stop() {
              localPreviews.delete(player);
              if (preview.current === player) preview.current = null;
              void context.close().catch(() => {});
            } };
            preview.current = player;
            localPreviews.add(player);
            await context.resume();
            if (preview.current !== player) return;
          }
          const result = await voiceRequest(controlSession, speak ? 'preview_voice' : 'test_connection', testFields());
          if (player && preview.current === player && result.pcm) {
            player.output.play(result.pcm);
            setTimeout(() => { if (preview.current === player) player.stop(); }, player.output.remainingMs() + 100);
          }
          if (!player || preview.current === player) setMessage(speak ? '' : '连接正常');
        } catch (error) {
          if (player && preview.current === player) player.stop();
          setMessage(voiceReasons[error.message] ?? '连接暂不可用');
        } finally { setBusy(false); }
      }
      async function globalAction(next) {
        setControlBusy(true);
        if (next !== true) broadcastControls({ stop: true });
        try {
          if (next === undefined) {
            await voiceRequest(controlSession, 'stop_all');
            setMessage('已全部停止');
          } else {
            const { controls } = await voiceRequest(controlSession, 'set_controls', { enabled: next });
            setPanel(old => old && { ...old, controls });
            broadcastControls(controls);
            setMessage(next ? '伴读已开启' : '伴读已关闭');
          }
        } catch { setMessage('总控操作未完成，请重试'); }
        finally { setControlBusy(false); }
      }
      function changeVolume(value) {
        setPanel(old => ({ ...old, controls: { ...old.controls, volume: value } }));
        broadcastControls({ volume: value });
        clearTimeout(volumeTimer.current);
        volumeTimer.current = setTimeout(() => {
          void voiceRequest(controlSession, 'set_controls', { volume: value }).catch(() => setMessage('音量保存失败，请重试'));
        }, 180);
      }
      function saveDraft(change) {
        if (!change || pendingDraft.current !== change) return;
        clearTimeout(change.timer);
        pendingDraft.current = null;
        const id = change.sessionId;
        const previous = draftWrites.get(id) ?? Promise.resolve();
        const write = previous.catch(() => {}).then(() => voiceRequest(id, 'draft', { text: change.text }));
        draftWrites.set(id, write);
        void write.then(result => {
          setPanel(old => old?.scopeId === id ? { ...old, draft: result.draft } : old);
        }).catch(() => {
          setDraftEdit(old => old === change ? { ...old, error: true } : old);
        }).finally(() => { if (draftWrites.get(id) === write) draftWrites.delete(id); });
        return write;
      }
      function editDraft(text, immediate = false) {
        if (!sessionId) return;
        clearTimeout(pendingDraft.current?.timer);
        const change = { sessionId, text, at: Date.now() };
        pendingDraft.current = change;
        setDraftEdit(change);
        setComposerDraft(sessionId, undefined);
        if (immediate) void saveDraft(change);
        else change.timer = setTimeout(() => void saveDraft(change), 500);
      }
      const muted = !job?.micActive;
      const state = running
        ? (job.cached && job.status === 'playing' ? '本地复播'
          : job.status === 'listening' ? (job.micActive ? '正在听，可以说话' : job.micPending ? '正在开启麦克风' : '麦克风已关')
          : voiceLabels[job.status]) : '';
      const savedDraft = panel?.scopeId === sessionId ? panel?.draft : null;
      const currentEdit = draftEdit?.sessionId === sessionId ? draftEdit : null;
      const newDraft = offered && (!currentEdit || offered.at > currentEdit.at && (offered.final || !currentEdit.text.trim()));
      const draft = (newDraft ? offered : currentEdit) ?? savedDraft;
      const draftText = draft?.text ?? '';
      const inComposer = Boolean(offered && offered.text === draftText.trim()
        && ['inserted', 'dismissed'].includes(offered.state));
      const error = job?.reason || job?.notice;
      const hint = error ? (voiceReasons[error] ?? failures[error] ?? '伴读暂不可用') : message;
      const field = { width: '100%', boxSizing: 'border-box', border: buttonStyle.border, borderRadius: 6, padding: '6px 8px',
        background: 'transparent', color: 'inherit', font: 'inherit' };
      const row = { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' };
      const card = { border: buttonStyle.border, borderRadius: 8, padding: 11, display: 'grid', gap: 8 };
      const subdued = { opacity: 0.75 };
      const action = (label, click, disabled = false, primary = false) => h('button', {
        type: 'button', onClick: click, disabled,
        style: primary ? { ...buttonStyle, background: '#2864d2', color: '#fff', borderColor: '#2864d2' } : buttonStyle,
      }, label);
      const change = (field, value) => setEdit(previous => ({ ...previous, [field]: value }));
      const textField = (label, fieldName, properties = {}) => h('label', null, label,
        h('input', { ...properties, value: edit[fieldName], style: field, onChange: e => change(fieldName, e.target.value) }));
      const select = (label, fieldName, choices) => h('label', null, label,
        h('select', { value: edit[fieldName], style: field, onChange: e => {
          const value = e.target.value;
          if (fieldName !== 'provider') return change(fieldName, value);
          const provider = panel.providers.find(item => item.id === value);
          setEdit(previous => ({ ...previous, provider: value, voices: provider.voices,
            voice: provider.voices[0].id, workspaceId: previous.workspaceId ?? '', region: previous.region ?? 'cn-beijing',
            apiKey: '', keySaved: panel.connections.some(item => item.id === previous.id && item.provider === value && item.keySaved) }));
        } },
          ...choices.map(value => h('option', { key: value.id, value: value.id }, value.name))));
      const available = sessionId && enabled && panel.connections.some(item => item.configured);
      return h('section', { style: { display: 'grid', alignContent: 'start', gap: 12, padding: 14, height: '100%',
        boxSizing: 'border-box', overflowY: 'auto', fontSize: 13, lineHeight: 1.55 } },
        h('header', { style: { ...row, justifyContent: 'space-between' } },
          h('strong', { style: { fontSize: 17 } }, '伴读'),
          manageConnections ? h('button', { type: 'button', 'aria-expanded': settings, style: buttonStyle,
            onClick: () => { setMessage(''); setSettings(!settings); } }, 'API 设置') : null),
        h('div', { style: card },
          h('div', { style: row },
            action('全部停止', () => void globalAction(), controlBusy),
            action(enabled ? '关闭伴读' : '开启伴读', () => void globalAction(!enabled), controlBusy || !panel)),
          panel ? h('label', { style: row }, '音量',
            h('input', { type: 'range', min: 0, max: 1, step: 0.05, value: panel.controls.volume,
              style: { flex: 1, minWidth: 65 }, onChange: e => changeVolume(Number(e.target.value)) }),
            h('span', null, Math.round(panel.controls.volume * 100) + '%')) : null),
        h('div', { style: row }, running
          ? [h('span', { key: 'mic' }, action(muted ? '开麦' : '关麦',
              () => muted ? void enableQuickMic(quickCall, false) : void disableQuickMic(quickCall), !job.ready || job.micPending)),
            h('span', { key: 'end' }, action('结束伴读', () => void stopQuick()))]
          : [h('span', { key: 'read' }, action('播报最近回复', () => { setMessage(''); void startQuick(sessionId, undefined, true, autoMic); }, !available || controlBusy, true)),
            h('span', { key: 'talk' }, action('开始对话', () => { setMessage(''); void startQuick(sessionId); }, !available || controlBusy))]),
        state ? h('span', { role: 'status', style: subdued }, state + (job.connectionName ? ' · ' + job.connectionName : '')) : null,
        hint ? h('span', { role: 'status' }, hint) : null,
        sessionId ? h('div', { style: card },
          h('strong', null, '推荐草稿'),
          h('textarea', { 'aria-label': '推荐草稿', value: draftText, maxLength: 6000, rows: 4,
            placeholder: '可以直接编辑，也可以问伴读下一步该怎么给主 Agent 说。',
            style: { ...field, resize: 'vertical', minHeight: 68, lineHeight: 1.5 },
            onChange: event => editDraft(event.target.value),
            onBlur: () => { if (pendingDraft.current?.sessionId === sessionId) void saveDraft(pendingDraft.current); },
          }),
          h('div', { style: row },
            action(copyDraft ? '复制草稿' : '填入输入框', async () => {
              if (pendingDraft.current?.sessionId === sessionId) void saveDraft(pendingDraft.current);
              if (copyDraft) {
                try { await copyDraft(draftText); setMessage('草稿已复制，可以粘贴回 Codex。'); }
                catch { setMessage('剪贴板不可用，可以从草稿框手动复制。'); }
              } else offerComposerDraft(sessionId, draftText, { auto: true, manual: true, final: Boolean(draft?.final), id: draft?.id });
            }, !draftText.trim() || inComposer),
            action('一键清空', () => editDraft('', true), !draftText),
            inComposer ? h('span', { role: 'status', style: subdued }, '已填入输入框') : null),
          currentEdit?.error ? h('span', { role: 'status' }, '草稿没保存成功，编辑内容仍在。') : null) : null,
        manageConnections && settings && panel ? h('div', { style: card },
          h('div', { style: { ...row, justifyContent: 'space-between' } },
            h('strong', null, '语音连接'), action('新增连接', () => setEdit({
              id: undefined, name: '', provider: 'bailian', workspaceId: '', region: 'cn-beijing', voice: 'Tina',
              voices: bailian.voices, apiKey: '',
            }), busy || running)),
          ...panel.connections.map(item => h('div', { key: item.id, style: { ...row, borderTop: buttonStyle.border, paddingTop: 8 } },
            h('div', { style: { flex: '1 1 125px', minWidth: 0, overflowWrap: 'anywhere' } },
              h('strong', null, item.name), h('div', { style: subdued },
                [item.providerName, item.id === panel.preferredId ? '首选' : '备用', item.configured ? '' : '待配置'].filter(Boolean).join(' · '))),
            item.id === panel.preferredId || !item.configured ? null : action('设为首选',
              () => void changeConnection('prefer_connection', { connectionId: item.id }, '首选连接已更新'), busy || running),
            action('编辑', () => setEdit({ ...item, apiKey: '' }), busy || running))),
          edit ? h('form', { onSubmit: event => {
            event.preventDefault();
            void changeConnection('save_connection', testFields(), '连接已保存');
          }, style: { borderTop: buttonStyle.border, paddingTop: 8, display: 'grid', gap: 8 } },
            h('fieldset', { disabled: busy || running, style: { border: 0, padding: 0, margin: 0, minWidth: 0, display: 'grid', gap: 8 } },
              textField('连接名称', 'name', { required: true, maxLength: 60, placeholder: '例如：百炼北京或豆包备用' }),
              select('服务商', 'provider', panel.providers),
              edit.provider === 'bailian' ? select('地域', 'region', [
                { id: 'cn-beijing', name: '北京' }, { id: 'ap-southeast-1', name: '新加坡' },
              ]) : null,
              edit.provider === 'bailian' ? textField('业务空间 ID', 'workspaceId',
                { required: true, placeholder: '从百炼业务空间复制' }) : null,
              textField('API Key', 'apiKey', { type: 'password', autoComplete: 'off', required: !edit.keySaved,
                placeholder: edit.keySaved ? '已保存，留空沿用' : edit.provider === 'bailian' ? '粘贴此业务空间的 API Key' : '粘贴豆包语音控制台的 API Key' }),
              select('音色', 'voice', edit.voices),
              h('div', { style: row }, h('button', { type: 'submit', style: buttonStyle }, '保存'),
                action('测试连接', () => void test(false)), action('试听', () => void test(true), !enabled),
                action('取消', () => setEdit(null)),
                edit.id && edit.id !== 'primary' ? action('移除', () => {
                  void changeConnection('remove_connection', { connectionId: edit.id }, '连接已移除');
                  setEdit(null);
                }) : null))) : null) : null);
    }

    function capsuleDisplacement(width, height) {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d');
      if (!context) return '';
      const map = context.createImageData(width, height);
      const radius = height / 2;
      const halfStraight = Math.max(0, width / 2 - radius);
      const rim = Math.min(11, radius);
      for (let y = 0; y < height; y++) {
        const dy = y + 0.5 - radius;
        for (let x = 0; x < width; x++) {
          const cx = x + 0.5 - width / 2;
          const dx = cx - Math.max(-halfStraight, Math.min(halfStraight, cx));
          const length = Math.hypot(dx, dy);
          const inset = radius - length;
          // Only the curved bevel bends the background. Sample toward the centre at the rim.
          const shift = inset >= 0 && inset < rim && length > 0 ? 124 * (1 - inset / rim) ** 2 / length : 0;
          const pixel = 4 * (y * width + x);
          map.data[pixel] = 128 - dx * shift;
          map.data[pixel + 1] = 128 - dy * shift;
          map.data[pixel + 2] = 128;
          map.data[pixel + 3] = 255;
        }
      }
      context.putImageData(map, 0, 0);
      return canvas.toDataURL('image/png');
    }
    function Caption({ anchor, track }) {
      const [caption, setCaption] = useState(() => track.current());
      useEffect(() => {
        const update = () => setCaption(track.current());
        update();
        const timer = setInterval(update, 80);
        return () => clearInterval(timer);
      }, [track]);
      const bubble = useRef(null);
      const displacementImage = useRef(null);
      const filterId = useRef(null);
      const dimensions = useRef('');
      filterId.current ??= 'tingdu-glass-' + crypto.randomUUID();
      function place() {
        const element = bubble.current;
        const button = anchor.current;
        if (!element || !button) return;
        const rect = button.getBoundingClientRect();
        const { width, height } = element.getBoundingClientRect();
        const left = Math.max(10, Math.min(window.innerWidth - width - 10, rect.left + (rect.width - width) / 2));
        const top = rect.top >= height + 18 ? rect.top - height - 8 : rect.bottom + 8;
        element.style.left = left + 'px';
        element.style.top = Math.min(window.innerHeight - height - 10, top) + 'px';
        element.style.visibility = rect.bottom < 0 || rect.top > window.innerHeight ? 'hidden' : 'visible';
        const size = Math.ceil(width) + 'x' + Math.ceil(height);
        if (width && height && dimensions.current !== size && displacementImage.current) {
          dimensions.current = size;
          const image = displacementImage.current;
          image.setAttribute('width', Math.ceil(width));
          image.setAttribute('height', Math.ceil(height));
          image.setAttribute('href', capsuleDisplacement(Math.ceil(width), Math.ceil(height)));
        }
      }
      useLayoutEffect(() => {
        const element = bubble.current;
        if (!element) return;
        if (typeof element.showPopover === 'function') element.showPopover();
        window.addEventListener('scroll', place, true);
        window.addEventListener('resize', place);
        return () => {
          window.removeEventListener('scroll', place, true);
          window.removeEventListener('resize', place);
          if (element.matches(':popover-open')) element.hidePopover();
        };
      }, [Boolean(caption)]);
      useLayoutEffect(place);
      if (!caption) return null;
      return h('div', { ref: bubble, popover: 'manual', role: 'tooltip', 'data-tingdu-caption': '',
        style: { position: 'fixed', inset: 'auto', margin: 0, zIndex: 1000, pointerEvents: 'none',
          boxSizing: 'border-box', maxWidth: 'min(31rem, calc(100vw - 20px))', width: 'max-content',
          padding: '11px clamp(16px, 4vw, 26px)', borderRadius: 999,
          border: '1px solid light-dark(rgba(132,165,211,.38), rgba(221,234,255,.29))',
          background: 'radial-gradient(ellipse at 5% 65%, rgba(151,197,255,.26), transparent 45%), '
            + 'radial-gradient(ellipse at 97% 84%, rgba(254,191,160,.20), transparent 36%), '
            + 'linear-gradient(170deg, rgba(255,255,255,.26), transparent 44%), '
            + 'light-dark(rgba(238,246,255,.27), rgba(29,41,62,.38))',
          backdropFilter: 'url(#' + filterId.current + ') blur(2px) saturate(135%)',
          boxShadow: '0 10px 20px -9px rgba(47,71,113,.31), 0 2px 5px rgba(38,63,108,.10), '
            + 'inset 0 1px 2px rgba(255,255,255,.97), inset 0 -1px 2px rgba(255,255,255,.91), '
            + 'inset 2px 0 5px rgba(134,177,240,.31), inset -2px 0 5px rgba(248,182,147,.21)',
          color: 'light-dark(#182333, #f2f7ff)',
          textShadow: '0 1px 2px light-dark(rgba(255,255,255,.95), rgba(9,18,35,.65))',
          fontSize: 15, fontWeight: 600, lineHeight: 1.5, textAlign: 'center', overflowWrap: 'anywhere' },
      }, h('svg', { width: 0, height: 0, 'aria-hidden': true, style: { position: 'absolute' } },
        h('filter', { id: filterId.current, x: 0, y: 0, width: 1, height: 1, colorInterpolationFilters: 'sRGB' },
          h('feImage', { ref: displacementImage, x: 0, y: 0, preserveAspectRatio: 'none', result: 'bevel' }),
          h('feDisplacementMap', { in: 'SourceGraphic', in2: 'bevel', scale: 22, xChannelSelector: 'R', yChannelSelector: 'G' }))),
      h('span', { 'aria-hidden': true, style: { position: 'absolute', inset: 1, borderRadius: 'inherit',
        background: 'radial-gradient(ellipse 29% 5px at 22% 2px, rgba(255,255,255,.97), transparent), '
          + 'radial-gradient(ellipse 24% 5px at 82% 100%, rgba(233,246,255,.92), transparent)',
      } }), h('span', { style: { position: 'relative' } }, caption.parts
        ? caption.parts.map((part, i) => h('span', { key: i,
          style: i === caption.spoken ? { color: 'light-dark(#064798, #e3f2ff)',
            background: 'light-dark(rgba(111,182,255,.25), rgba(136,195,255,.26))', borderRadius: 5,
            boxShadow: '0 0 7px rgba(139,199,255,.45)' }
            : i < caption.spoken ? { color: 'light-dark(#285583, #c5dbfa)' } : undefined,
        }, part))
        : caption.text));
    }
    const failures = {
      policy_denied: '伴读已停用或此会话未获授权',
      source_unavailable: '无法读取这条已完成的回复',
      experiment_no_compact_script: '写稿未通过校验，可重试或切换标准压缩',
      voice_unavailable: '选中的语音引擎暂不可用',
      tts_failed: '语音合成失败，可重试',
      input_too_large: '这条回复太长。',
      player_busy: '已有播报正在运行。',
      playback_stopping: '播放器正在停止，请再试一次。',
      internal: '伴读暂不可用，可重试',
    };
    let quickCall = null;
    let quickJob = null;
    let quickStopping = Promise.resolve();

    function setQuickJob(next) {
      quickJob = next;
      listeners.forEach(listener => listener());
    }

    function updateQuick(call, fields) {
      if (quickCall === call) setQuickJob({ ...quickJob, ...fields });
    }

    function stopQuick(reason) {
      const call = quickCall;
      if (!call) {
        if (quickJob) setQuickJob(null);
        return quickStopping;
      }
      quickCall = null;
      call.abort.abort();
      clearTimeout(call.idleTimer);
      call.disconnect?.();
      call.stream?.getTracks().forEach(track => track.stop());
      call.output?.interrupt();
      if (call.context) void call.context.close().catch(() => {});
      setQuickJob(reason && reason !== 'stopped'
        ? { sessionId: call.sessionId, messageId: call.messageId, status: 'failed', reason }
        : null);
      if (call.started) {
        quickStopping = voiceRequest(call.sessionId, 'stop', { callId: call.id },
          { keepalive: true, signal: AbortSignal.timeout(3500) }).catch(() => {});
      }
      return quickStopping;
    }

    function quickRequest(call, action, fields) {
      return voiceRequest(call.sessionId, action, { callId: call.id, ...fields }, { signal: call.abort.signal });
    }

    async function startQuick(sessionId, messageId, latest = false, autoMic = true) {
      const previous = stopQuick();
      const standalone = !messageId && !latest;
      const call = { id: crypto.randomUUID(), sessionId, messageId, latest, abort: new AbortController() };
      quickCall = call;
      setQuickJob({ sessionId, messageId, status: standalone ? 'opening_mic' : 'preparing', micPending: standalone });
      try {
        if (!window.AudioContext) throw new Error('audio_unavailable');
        call.context = new AudioContext();
        call.output = createVoiceAudio(call.context);
        // Start audio and, for explicit conversations, microphone access during the click.
        const audioReady = call.context.resume();
        if (standalone) {
          await Promise.all([audioReady, openQuickMic(call)]);
          updateQuick(call, { status: 'preparing', micPending: false });
        } else await audioReady;
        await previous;
        if (quickCall !== call) return;
        call.started = true;
        await quickRequest(call, latest ? 'start_latest' : messageId ? 'start_brief' : 'start', { messageId });
        while (quickCall === call) {
          const result = await quickRequest(call, 'poll');
          if (quickCall !== call) return;
          if (!result.active) {
            void stopQuick(result.events.find(item => item.kind === 'closed')?.reason ?? 'provider_disconnected');
            return;
          }
          if (latest && result.messageId && quickJob.messageId !== result.messageId) {
            call.messageId = result.messageId;
            updateQuick(call, { messageId: result.messageId });
          }
          if (typeof result.volume === 'number') call.output.setVolume(result.volume);
          if (result.connectionName && result.connectionName !== quickJob.connectionName)
            updateQuick(call, { connectionName: result.connectionName });
          if (result.ready && (standalone || autoMic) && !call.autoMicAttempted) {
            call.autoMicAttempted = true;
            void enableQuickMic(call, false);
          }
          if (result.micReady && call.stream && !call.disconnect) {
            captureVoice(call, pcm => quickRequest(call, 'audio', { pcm }), reason => void disableQuickMic(call, reason));
            updateQuick(call, { micPending: false, micActive: true, ...(standalone && quickJob.status === 'preparing' ? { status: 'listening' } : {}) });
          }
          for (const event of result.events) {
            if (event.kind === 'draft') offerComposerDraft(sessionId, event.suggestion ?? event.text, { at: event.at });
            if (event.kind === 'notice' && ['draft_incomplete', 'history_write_failed', 'replay_offline'].includes(event.code)) {
              if (event.code === 'replay_offline' && call.stream) void disableQuickMic(call, event.code);
              updateQuick(call, { notice: event.code });
            }
            if (event.kind === 'compose_draft') offerComposerDraft(sessionId, event.draft.text,
              { auto: true, final: true, id: event.draft.id, at: event.draft.at });
            if (event.kind === 'interrupt') {
              call.output.interrupt();
              call.subtitleTrack = undefined;
              call.blockOutput = false;
              call.awaitDrain = false;
              if (!event.reconnecting) call.interactive = true;
              clearTimeout(call.idleTimer);
              updateQuick(call, { caption: null, ...(event.reconnecting ? { status: 'preparing', connectionName: '' } : {}) });
            }
            if (event.kind === 'replay' && !call.blockOutput) {
              if (event.pcm) call.output.play(event.pcm);
              else if (event.audioId) {
                const asset = encodeURIComponent('/audio/' + event.audioId + '.mp3');
                const response = await fetch('api/tingdu/panel?target=' + asset, { signal: call.abort.signal });
                if (!response.ok) throw new Error('audio_unavailable');
                const sound = await call.context.decodeAudioData(await response.arrayBuffer());
                if (quickCall !== call) return;
                if (!call.blockOutput) call.output.playBuffer(sound);
              }
              if (!call.blockOutput) {
                const track = createSubtitleTrack(call.output, event.subtitles);
                if (event.text) track.text(event.text, true);
                track.finish();
                call.subtitleTrack = track;
                updateQuick(call, { status: 'playing', cached: true, caption: track });
              }
            }
            if (event.kind === 'audio' && !call.blockOutput) {
              call.output.play(event.pcm);
              call.subtitleTrack ??= createSubtitleTrack(call.output);
              if (quickJob.status !== 'playing')
                updateQuick(call, { status: 'playing', ready: result.ready, caption: call.subtitleTrack });
            }
            if (event.kind === 'caption' && !call.blockOutput) {
              call.subtitleTrack ??= createSubtitleTrack(call.output);
              call.subtitleTrack.text(event.text, event.replace);
            }
            if (event.kind === 'caption_end' && !call.blockOutput) call.subtitleTrack?.finish();
            if (event.kind === 'state' && (quickJob.micActive || (!messageId && !latest))) {
              if (event.value === 'listening' && call.output.remainingMs() > 0) call.awaitDrain = true;
              else updateQuick(call, { status: event.value });
            }
            if (event.kind === 'state' && event.value === 'thinking') call.awaitDrain = false;
            if (event.kind === 'brief_done') {
              call.awaitDrain = true;
              call.idleTimer = setTimeout(() => {
                if (quickCall === call && !call.interactive) void stopQuick();
              }, call.output.remainingMs() + 45000);
            }
          }
          if (Boolean(result.ready) !== Boolean(quickJob.ready)) updateQuick(call, { ready: Boolean(result.ready) });
          if (call.awaitDrain && call.output.remainingMs() === 0 && !quickJob.micPending) {
            call.awaitDrain = false;
            updateQuick(call, { status: quickJob.micActive ? 'listening' : 'ready', caption: null });
          }
        }
      } catch (error) {
        if (quickCall === call) void stopQuick(error.message);
      }
    }

    async function disableQuickMic(call, reason = '') {
      if (!call || quickCall !== call || call.disablingMic) return;
      call.disablingMic = true;
      call.disconnect?.();
      call.disconnect = null;
      const stream = call.stream;
      call.stream = null;
      stream?.getTracks().forEach(track => track.stop());
      updateQuick(call, { micActive: false, micPending: true, notice: reason });
      try { await quickRequest(call, 'disable_mic'); }
      catch {}
      finally {
        call.disablingMic = false;
        updateQuick(call, { micPending: false });
      }
    }

    async function openQuickMic(call) {
      if (call.stream) return;
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('mic_unavailable');
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
          video: false,
        });
      } catch (error) {
        throw new Error(error.name === 'NotFoundError' ? 'mic_missing' : 'mic_denied');
      }
      if (quickCall !== call) { stream.getTracks().forEach(track => track.stop()); return; }
      call.stream = stream;
      stream.getAudioTracks().forEach(track => track.addEventListener('ended', () => {
        if (call.stream === stream) void disableQuickMic(call, 'mic_denied');
      }, { once: true }));
    }

    async function enableQuickMic(call, forceInterrupt) {
      if (!call || quickCall !== call || call.disablingMic || quickJob.micPending) return;
      updateQuick(call, { micPending: true, notice: '' });
      try {
        await openQuickMic(call);
        if (quickCall !== call) return;
        if (forceInterrupt) {
          call.blockOutput = true;
          call.output.interrupt();
          call.subtitleTrack = undefined;
          updateQuick(call, { caption: null });
        }
        const result = await quickRequest(call, forceInterrupt ? 'enable_mic' : 'arm_mic');
        if (!result.ok) throw new Error('provider_disconnected');
        updateQuick(call, { micPending: false });
      } catch (error) {
        if (quickCall !== call) return;
        if (call.stream) void stopQuick(error.message);
        else updateQuick(call, { micPending: false, notice: error.message });
      }
    }

    function SpeakMessage({ sessionId, messageId, autoMic = true }) {
      const anchor = useRef(null);
      const hovered = useSyncExternalStore(observe, () => hoveredSpeaker === anchor);
      function clearHover() {
        if (hoveredSpeaker === anchor) setHoveredSpeaker(null);
      }
      useEffect(() => clearHover, [sessionId, messageId]);
      const quick = useSyncExternalStore(observe, () => quickJob?.sessionId === sessionId && quickJob.messageId === messageId ? quickJob : null);
      const active = Boolean(quick && quick.status !== 'failed');
      const reason = quick?.reason ?? quick?.notice;
      const failure = reason && (failures[reason] ?? voiceReasons[reason] ?? '伴读暂不可用，可重试。');
      const detail = active ? '结束本次伴读' : '用伴读播放这条回复';
      const path = active
        ? 'M7 7h10v10H7z'
        : 'M3 9v6h4l5 4V5L7 9H3m13-1a6 6 0 0 1 0 8m3-11a10 10 0 0 1 0 14';
      function toggle() {
        if (!sessionId || !messageId) return;
        if (active) void stopQuick();
        else void startQuick(sessionId, messageId, false, autoMic);
      }
      const compactButton = { padding: '0 3px', border: 0, color: 'inherit', background: 'transparent',
        font: 'inherit', fontSize: 12, cursor: 'pointer', whiteSpace: 'nowrap' };
      const caption = hovered && quick?.status === 'playing' ? quick.caption : null;
      return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0, whiteSpace: 'nowrap' },
      }, h('button', {
        onPointerEnter: event => { if (event.pointerType === 'mouse') setHoveredSpeaker(anchor); },
        onPointerLeave: clearHover,
        ref: anchor, type: 'button', title: detail, 'aria-label': detail, 'aria-pressed': active,
        'aria-busy': quick?.status === 'preparing', 'data-tingdu-reply-action': '', onClick: toggle,
        style: { background: active ? 'color-mix(in srgb, currentColor 12%, transparent)' : 'transparent',
          cursor: 'pointer', border: 0, padding: 0, borderRadius: 6, width: 26, height: 26, flexShrink: 0,
          display: 'inline-grid', placeItems: 'center', color: 'inherit', opacity: active ? 1 : 0.7 },
      }, h('svg', { viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.6, strokeLinejoin: 'round', strokeLinecap: 'round', 'aria-hidden': true },
      h('path', { d: path }))),
      active && quick.ready ? h('button', { type: 'button', style: compactButton, disabled: quick.micPending,
        onClick: () => quick.micActive ? void disableQuickMic(quickCall) : void enableQuickMic(quickCall, true),
      }, quick.micActive ? '关麦' : '语音追问') : null,
      active && quick.ready && quick.micActive && quick.status === 'playing' ? h('button', {
        type: 'button', style: compactButton, disabled: quick.micPending, onClick: () => void enableQuickMic(quickCall, true),
      }, '立即打断') : null,
      active && quick.micActive && quick.status !== 'playing' ? h('span', {
        role: 'status', style: { fontSize: 12 },
      }, quick.status === 'listening' ? '正在听' : voiceLabels[quick.status]) : null,
      quick?.cached && quick.status === 'playing' ? h('span', { role: 'status', style: { fontSize: 12 } }, '本地复播') : null,
      failure ? h('span', { role: 'status', style: { fontSize: 12 } }, failure) : null,
      caption ? h(Caption, { anchor, track: caption }) : null);
    }

    return {
      inject: ['betterSidebar', 'slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
          name: 'conversation.input.right', id: 'tingdu:compose-draft', order: 55,
          inject: sessionId => ({ sessionId, currentSession: () => ctx.betterSidebar.getSnapshot().sessionId }),
        }, ComposerDraft));
        ctx.slots.inject('conversation.chat.assistant-actions', () => ctx.slots.register({
          name: 'conversation.chat.assistant-actions', id: 'tingdu:speak-reply', order: 60,
          inject: sessionId => ({ sessionId }),
        }, SpeakMessage));
        ctx.effect(() => {
          const onHidden = () => { if (document.hidden) void stopQuick(); };
          const onPageHide = () => void stopQuick();
          const onBlur = () => setHoveredSpeaker(null);
          const timer = setInterval(() => {
            if (quickJob && ctx.betterSidebar.getSnapshot().sessionId !== quickJob.sessionId) void stopQuick();
          }, 250);
          document.addEventListener('visibilitychange', onHidden);
          window.addEventListener('pagehide', onPageHide);
          window.addEventListener('blur', onBlur);
          return () => {
            clearInterval(timer);
            document.removeEventListener('visibilitychange', onHidden);
            window.removeEventListener('pagehide', onPageHide);
            window.removeEventListener('blur', onBlur);
            onBlur();
            void stopQuick();
          };
        });
        ctx.effect(() => ctx.betterSidebar.registerTab({
          id: 'tingdu:readmate', title: '伴读', description: '听回复、开口追问、生成草稿',
          single: true, order: 45, component: VoicePanel,
        }));
      },
    };
  },
});
