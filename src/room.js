/**
 * 一间聊天室。
 *
 * 所有人共用这一个房间：进来的每一个人都能听见所有人说话，
 * 四位病人也在这里——什么时候接话、什么时候插嘴、什么时候集体打盹，
 * 都由这间屋子自己拿主意，前端只管显示。
 *
 * 房间靠「定时唤醒」维持呼吸：有人在场时每两秒醒一次，看一眼有没有人说话；
 * 所有人都走了就停钟，不再耗着。
 */

import { PERSONAS, CHAT_RULES, PERSONA_NAMES, HUMAN_PREFIX } from './personas.js';

const HISTORY_MAX = 8;        // 上下文只留最近八句
const TICK_MS = 2000;         // 醒来的间隔
const QUIET_MS = 1500;        // 房间静了这么久，病人才会自己开腔
const COOLDOWN_MS = 4000;     // 同一个人两句话之间至少隔这么久
const API_GAP_MS = 1000;      // 两次问模型之间至少隔这么久
const SLEEP_MS = 240000;      // 真人四分钟不吭声，全屋休眠
const REPLY_COUNT = 3;        // 你说一句，最多几个人接
const INPUT_MAX = 60;         // 一条消息最多多少字
const SPEAK_MAX = 30;         // 病人一句话最多多少字
const SEND_GAP_MS = 400;      // 同一个人两次发言的最小间隔

const DEFAULT_ENDPOINT = 'https://open.bigmodel.cn/api/paas/v4/chat/completions';
const DEFAULT_MODEL = 'glm-4-flash';

const NAME_RE = new RegExp('^' + HUMAN_PREFIX + '(_(\\d+))?$');

export class Room {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.storage = ctx.storage;

    this.history = [];
    this.lastSpoke = {};
    this.lastActivity = Date.now();
    this.lastHuman = 0;
    this.lastApiCall = 0;
    this.issued = 0;          // 发到第几号，只增不减
    this.sentAt = new Map();
    this.loading = null;
    this.pending = 0;
    this.asleep = false;
  }

  /* 房间的记忆只在第一次用到时捞一次，之后一直放在内存里 */
  load() {
    if (!this.loading) {
      this.loading = (async () => {
        this.issued = (await this.storage.get('issued')) || 0;
        this.history = (await this.storage.get('history')) || [];
        this.lastHuman = (await this.storage.get('lastHuman')) || 0;
      })();
    }
    return this.loading;
  }

  /* ---------- 进门 ---------- */
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname !== '/ws') return new Response('Not Found', { status: 404 });
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected a WebSocket upgrade', { status: 426 });
    }

    await this.load();

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);

    const name = await this.pickName(url.searchParams.get('name'));
    server.serializeAttachment({ name });
    try { server.send('SYSTEM_INIT::' + name); } catch (err) { /* 连接刚建好就断，忽略 */ }

    console.log('[✔️ 进入房间] ' + name + ' 已上线');

    if (this.asleep) {
      this.asleep = false;
      console.log('[🔥 系统日志] 检测到用户进入，AI 永动机重启！');
    }

    this.lastActivity = Date.now();
    await this.ensureTick();
    this.announce();

    return new Response(null, { status: 101, webSocket: client });
  }

  /* 名字：本机带来的号若还没被别人占着，就还给他；否则发新号 */
  async pickName(wanted) {
    const want = String(wanted || '').trim();
    const hit = NAME_RE.exec(want);
    const num = hit ? (hit[2] ? parseInt(hit[2], 10) : 1) : 0;
    const taken = this.namesInUse();

    if (hit && num >= 1 && num <= this.issued && !taken.has(num)) return want;

    this.issued += 1;
    await this.storage.put('issued', this.issued);
    return this.issued === 1 ? HUMAN_PREFIX : HUMAN_PREFIX + '_' + this.issued;
  }

  /* 正在屋里的人占着哪些号 */
  namesInUse() {
    const used = new Set();
    for (const ws of this.ctx.getWebSockets()) {
      const att = safeAttachment(ws);
      if (!att || !att.name) continue;
      const hit = NAME_RE.exec(att.name);
      if (hit) used.add(hit[2] ? parseInt(hit[2], 10) : 1);
    }
    return used;
  }

  /* ---------- 有人说话 ---------- */
  async webSocketMessage(ws, raw) {
    await this.load();

    const att = safeAttachment(ws);
    if (!att || !att.name) return;

    const text = String(raw == null ? '' : raw).slice(0, 512);
    const cut = text.indexOf('::');
    const body = (cut >= 0 ? text.slice(cut + 2) : text).trim().slice(0, INPUT_MAX);
    if (!body) return;

    // 同一个人连发：丢掉来得太密的那条
    const now = Date.now();
    const last = this.sentAt.get(ws) || 0;
    if (now - last < SEND_GAP_MS) return;
    this.sentAt.set(ws, now);

    const sender = att.name;
    this.broadcast(sender + '::' + body);
    this.remember(sender, body);
    this.lastActivity = now;
    console.log('\n[👤 用户日志] ' + sender + ': ' + body);

    this.lastHuman = now;
    this.ctx.waitUntil(this.storage.put('lastHuman', now));
    this.answer(body);
  }

  async webSocketClose(ws) {
    this.sentAt.delete(ws);

    const att = safeAttachment(ws);
    if (att && att.name) console.log('[❌ 离开房间] ' + att.name + ' 已离线');

    if (!this.humansOnline()) {
      await this.storage.deleteAlarm();
      if (!this.asleep) {
        this.asleep = true;
        console.log('[🛑 系统日志] 网页已全部关闭，AI 进入休眠。');
      }
      return;
    }
    this.announce();
  }

  async webSocketError(ws) {
    this.sentAt.delete(ws);
  }

  /* ---------- 定时呼吸 ---------- */
  async alarm() {
    if (!this.humansOnline()) return;                // 屋里没人，不再续钟
    if (!this.env.ZHIPU_API_KEY) return;             // 没配钥匙，醒来也没用
    await this.storage.setAlarm(Date.now() + TICK_MS);
    await this.load();

    const now = Date.now();

    if (now - this.lastHuman > SLEEP_MS) {           // 真人很久没说话，全体休眠
      if (!this.asleep) {
        this.asleep = true;
        console.log('[💤 系统日志] 用户挂机超过4分钟，AI 进入休眠。');
      }
      return;
    }
    this.asleep = false;

    if (now - this.lastActivity < QUIET_MS) return;  // 刚有人说过，等等看

    const free = PERSONA_NAMES.filter((name) => now - (this.lastSpoke[name] || 0) > COOLDOWN_MS);
    if (!free.length) return;

    const who = free[Math.floor(Math.random() * free.length)];
    this.lastActivity = now;                         // 先记一笔，避免同一秒连开两次腔
    this.ctx.waitUntil(this.speak(who, 'chat', ''));
  }

  async ensureTick() {
    const current = await this.storage.getAlarm();
    if (current === null) await this.storage.setAlarm(Date.now() + TICK_MS);
  }

  /* ---------- 接话 ---------- */
  answer(humanText) {
    const pool = PERSONA_NAMES.slice();
    const picks = [];
    while (picks.length < REPLY_COUNT && pool.length) {
      picks.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0]);
    }
    for (const name of picks) {
      this.ctx.waitUntil(this.speak(name, 'reply', humanText));
    }
  }

  async speak(name, mode, humanText) {
    const persona = PERSONAS[name];
    if (!persona || !this.env.ZHIPU_API_KEY) return;
    if (this.pending >= 3) return;          // 已经有三个人在张嘴，不必再排
    this.pending += 1;

    try {
      // 两次问模型之间留出间隔，免得四面同时开火
      const wait = API_GAP_MS - (Date.now() - this.lastApiCall);
      if (wait > 0) await pause(wait);
      this.lastApiCall = Date.now();

      const prompt = mode === 'reply'
        ? '你是网友“' + name + '”，性格：' + persona + '\n' +
          '群友“' + HUMAN_PREFIX + '”说：“' + humanText + '”\n' +
          CHAT_RULES + '\n请立刻针对他的话发表看法：'
        : '你是网友“' + name + '”，性格：' + persona + '\n' +
          '群聊记录：\n' + this.historyText() + '\n' +
          CHAT_RULES + '\n请顺着记录开喷或反驳：';

      const res = await fetch(this.env.AI_ENDPOINT || DEFAULT_ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + this.env.ZHIPU_API_KEY
        },
        body: JSON.stringify({
          model: this.env.AI_MODEL || DEFAULT_MODEL,
          messages: [{ role: 'user', content: prompt }],
          max_tokens: 40,
          temperature: 0.9
        }),
        signal: AbortSignal.timeout(15000)
      });
      if (!res.ok) return;

      const data = await res.json();
      const choice = data && data.choices && data.choices[0];
      const raw = String((choice && choice.message && choice.message.content) || '').split('\n')[0];

      const line = this.tidy(raw);
      if (!line) return;

      await pause(100 + Math.random() * 700);   // 像人一样，想一想再说

      this.lastSpoke[name] = Date.now();
      this.remember(name, line);
      this.broadcast(name + '::' + line);
      console.log('[🤖  AI 日志] ' + name + ': ' + line);
    } catch (err) {
      const why = String(err && err.message ? err.message : err);
      if (why.indexOf('429') < 0) console.log('[❗️ ' + name + '日志] 报错: ' + why);
    } finally {
      this.pending -= 1;
    }
  }

  /* ---------- 说出口之前的把关 ---------- */
  tidy(raw) {
    let text = String(raw || '').replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '').trim();
    if (!text || text.length < 2) return '';
    if (text.includes('：') || text.includes(':')) return '';
    if (PERSONA_NAMES.includes(text)) return '';
    if (text.includes(HUMAN_PREFIX)) return '';
    for (const name of PERSONA_NAMES) {
      if (text.includes(name)) return '';
    }
    if (text.length > SPEAK_MAX) {
      if (Math.random() < 0.7) return '';
      text = text.slice(0, SPEAK_MAX);
    }
    return text;
  }

  /* ---------- 屋里的人数 ---------- */
  humansOnline() {
    return this.ctx.getWebSockets().filter((ws) => ws.readyState === 1).length;
  }

  announce() {
    const total = this.humansOnline() + PERSONA_NAMES.length;
    this.broadcast('SYSTEM_ONLINE::' + total);
  }

  /* ---------- 屋子里的记忆 ---------- */
  remember(sender, text) {
    this.history.push('[' + sender + ']: ' + text);
    while (this.history.length > HISTORY_MAX) this.history.shift();
    this.ctx.waitUntil(this.storage.put('history', this.history));
  }

  historyText() {
    return this.history.join('\n');
  }

  broadcast(payload) {
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(payload); } catch (err) { /* 断了的就不管 */ }
    }
  }
}

function safeAttachment(ws) {
  try { return ws.deserializeAttachment(); } catch (err) { return null; }
}

function pause(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
