/* 图灵聊天室前端：连上屋子，把话摆到该在的一边 */

const messagesEl = document.getElementById('messages');
const inputEl = document.getElementById('input');
const sendBtn = document.getElementById('send-btn');
const statusEl = document.getElementById('status');
const counterEl = document.getElementById('counter');
const meNameEl = document.getElementById('me-name');

const NAME_KEY = 'my_chat_name';
const LOG_KEY = 'chat_history';
const LOG_MAX = 60;
const LOG_KEEP_MS = 2 * 60 * 60 * 1000;   // 本地记录只留两小时
const HUMAN_PREFIX = '圆周率';            // 与房间里的人同名同姓，用来分辨谁是人

let savedName = localStorage.getItem(NAME_KEY) || '';
let myName = savedName;
let ws = null;
let connected = false;

/* ---------- 连接 ---------- */
function connect() {
  const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
  const query = myName ? '?name=' + encodeURIComponent(myName) : '';
  ws = new WebSocket(proto + location.host + '/ws' + query);

  ws.onopen = () => {
    connected = true;
    statusEl.textContent = '已连接';
    sendBtn.disabled = false;
    inputEl.focus();
  };

  ws.onmessage = (event) => {
    const text = String(event.data || '');

    // 进门时发的号：以房间为准，本机跟着改
    if (text.indexOf('SYSTEM_INIT::') === 0) {
      const name = text.slice('SYSTEM_INIT::'.length);
      if (name && name !== myName) {
        myName = name;
        savedName = name;
        localStorage.setItem(NAME_KEY, name);
        meNameEl.textContent = name;
      }
      paintEmpty();
      return;
    }

    // 屋里现在几个人（含四位病人）
    if (text.indexOf('SYSTEM_ONLINE::') === 0) {
      const n = parseInt(text.slice('SYSTEM_ONLINE::'.length), 10);
      if (connected && n > 0) statusEl.textContent = '已连接 · ' + n + '人在线';
      return;
    }

    let sender = '';
    let content = text;
    const cut = text.indexOf('::');
    if (cut >= 0) {
      sender = text.slice(0, cut);
      content = text.slice(cut + 2);
    }

    render(sender, content);
    store(sender, content);
  };

  ws.onclose = () => {
    connected = false;
    statusEl.textContent = '断开，重连中…';
    sendBtn.disabled = true;
    setTimeout(connect, 2000);
  };

  ws.onerror = () => {
    try { ws.close(); } catch (err) { /* 已经在关了 */ }
  };
}

/* ---------- 渲染 ---------- */
function render(sender, content) {
  clearEmpty();

  const wrap = document.createElement('div');
  wrap.className = 'msg';

  const isHuman = sender.indexOf(HUMAN_PREFIX) === 0;
  const isMine = sender && sender === myName;

  if (isMine) wrap.classList.add('msg--mine');
  else if (isHuman) wrap.classList.add('msg--human');
  if (!sender) wrap.classList.add('msg--sys');

  if (sender) {
    const label = document.createElement('span');
    label.className = 'sender';
    label.textContent = sender;
    wrap.appendChild(label);
  }

  const body = document.createElement('span');
  body.className = 'content';
  body.textContent = content;      // 只用文本，不认任何标签
  wrap.appendChild(body);

  messagesEl.appendChild(wrap);
  scrollToEnd();
}

function clearEmpty() {
  const empty = messagesEl.querySelector('.msg--empty');
  if (empty) empty.remove();
}

function paintEmpty() {
  if (messagesEl.childElementCount) return;
  const hint = document.createElement('div');
  hint.className = 'msg msg--empty';
  hint.textContent = '他们已经在吵了，插一句试试。';
  messagesEl.appendChild(hint);
}

function scrollToEnd() {
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

/* ---------- 本地存档 ---------- */
function store(sender, content) {
  if (!sender || !content) return;
  let history = [];
  try { history = JSON.parse(localStorage.getItem(LOG_KEY) || '[]'); } catch (err) { history = []; }
  if (!Array.isArray(history)) history = [];

  history.push({ sender, content, time: Date.now() });
  while (history.length > LOG_MAX) history.shift();
  try { localStorage.setItem(LOG_KEY, JSON.stringify(history)); } catch (err) { /* 存不下就算了 */ }
}

function restore() {
  let history = [];
  try { history = JSON.parse(localStorage.getItem(LOG_KEY) || '[]'); } catch (err) { history = []; }
  if (!Array.isArray(history)) history = [];

  const now = Date.now();
  const fresh = history.filter((m) => m && now - (m.time || 0) < LOG_KEEP_MS);

  messagesEl.innerHTML = '';
  if (!fresh.length) {
    paintEmpty();
    return;
  }
  for (const m of fresh) render(m.sender, m.content);
}

/* ---------- 发话 ---------- */
function send() {
  const text = inputEl.value.trim();
  if (!text) return;
  if (!connected || !ws || ws.readyState !== WebSocket.OPEN) return;

  ws.send(myName + '::' + text);
  inputEl.value = '';
  counterEl.textContent = '0 / 60';
  inputEl.focus();
}

function updateCounter() {
  counterEl.textContent = inputEl.value.length + ' / 60';
}

sendBtn.addEventListener('click', send);
inputEl.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  if (e.isComposing || e.keyCode === 229) return;   // 中文输入法选词时的回车不算发送
  e.preventDefault();
  send();
});
inputEl.addEventListener('input', updateCounter);

// 手机上弹出键盘时，把最新一句顶上来
inputEl.addEventListener('focus', () => setTimeout(scrollToEnd, 260));

if (savedName) meNameEl.textContent = savedName;

restore();
connect();
