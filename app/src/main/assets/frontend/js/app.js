import { api, connectLive } from "./api.js";
import * as db from "./db.js";

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const KEYPAD = [
  ["1", ""],
  ["2", "ABC"],
  ["3", "DEF"],
  ["4", "GHI"],
  ["5", "JKL"],
  ["6", "MNO"],
  ["7", "PQRS"],
  ["8", "TUV"],
  ["9", "WXYZ"],
  ["*", ""],
  ["0", "+"],
  ["#", ""],
];

const STATUS_LABELS = {
  answered: "Отвечен",
  missed: "Пропущен",
  declined: "Отклонён",
  busy: "Занято",
  failed: "Ошибка",
  cancelled: "Отменён",
  noanswer: "Нет ответа",
  ringing: "Звонок",
  dialing: "Вызов",
};

const state = {
  settings: null,
  snapshot: { account: {}, calls: [], devices: { items: [] } },
  calls: [],
  history: [],
  contacts: [],
  tab: "history",
  filter: "all",
  search: "",
  incomingCallId: null,
  incomingSeen: new Set(),
  autoAnswerTimers: new Map(),
  openDtmf: new Set(),
  transferCallId: null,
  editingContactId: null,
  syncBusy: false,
  statusBusy: false,
  dndDeclined: null,
};

const desktop = { available: false };

/* ------------------------------------------------------------------ утилиты */
const esc = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[char]));

const digitsOnly = (value) => String(value ?? "").replace(/\D/g, "");

// Мы сами посылаем 180 Ringing, поэтому входящий звонок почти сразу уходит
// в state=early. Такой звонок всё ещё должен показывать «Ответить».
const RINGING_CALL_STATES = new Set(["incoming", "early", "connecting"]);
const isRingingIncoming = (call) =>
  Boolean(call) &&
  call.direction === "in" &&
  !call.answeredAt &&
  RINGING_CALL_STATES.has(call.state);

// PJSUA2 выдаёт первому звонку id=0. Это валидный id, поэтому проверять
// его через `if (!id)` нельзя — иначе кнопки молча не срабатывают.
const isCallId = (value) =>
  value !== null &&
  value !== undefined &&
  value !== "" &&
  Number.isFinite(Number(value)) &&
  Number(value) >= 0;

function fmtTime(ms) {
  if (!ms) return "";
  return new Date(ms).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
}

function fmtDur(seconds) {
  let total = Math.max(0, Math.floor(Number(seconds) || 0));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours) return `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  return `${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function dayLabel(ms) {
  const date = new Date(ms);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return "Сегодня";
  if (date.toDateString() === yesterday.toDateString()) return "Вчера";
  return date.toLocaleDateString("ru-RU", {
    day: "numeric",
    month: "long",
    year: date.getFullYear() !== today.getFullYear() ? "numeric" : undefined,
  });
}

function initials(text) {
  const clean = String(text ?? "").trim();
  if (!clean) return "?";
  if (/^[\d+*#]+$/.test(clean)) return clean.slice(0, 2);
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

function uid() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function normNumber(value) {
  return digitsOnly(value);
}

function hexToRgb(color) {
  const value = String(color || "").replace("#", "");
  if (!/^[0-9a-f]{6}$/i.test(value)) return "56, 189, 248";
  return [0, 2, 4].map((index) => parseInt(value.slice(index, index + 2), 16)).join(", ");
}

function opacityPercent(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 100;
  return Math.max(40, Math.min(100, Math.round(number <= 1 ? number * 100 : number)));
}

function applyView(ui) {
  const color = /^#[0-9a-fA-F]{6}$/.test(ui?.accentColor || "")
    ? ui.accentColor
    : "#38bdf8";
  const percent = opacityPercent(ui?.opacity ?? 1);
  document.documentElement.style.setProperty("--accent", color);
  document.documentElement.style.setProperty("--accent-rgb", hexToRgb(color));
  document.body.style.opacity = desktop.available ? "" : String(percent / 100);
  const api = desktopApi();
  if (api?.setView) Promise.resolve(api.setView(color, percent / 100)).catch(() => {});
}

function desktopApi() {
  return window.pywebview?.api || null;
}

function desktopNotifyIncoming() {
  const api = desktopApi();
  if (!desktop.available || !api?.incoming) return;
  const incoming = state.calls.find(isRingingIncoming);
  const ui = state.settings?.ui || {};
  const audio = state.settings?.audio || {};
  const dnd = Boolean(ui.dnd);
  Promise.resolve(
    api.incoming(Boolean(incoming) && !dnd, {
      name: incoming ? displayName(incoming) : "",
      number: incoming?.number || "",
      showOnIncoming: ui.showOnIncoming !== false && !dnd,
      ringEnabled: audio.ringEnabled !== false && !dnd,
      ringVolume: Number(audio.ringVolume ?? 0.6),
    })
  ).catch(() => {});
}

function initDesktop() {
  const activateDesktop = () => {
    desktop.available = true;
    document.body.classList.add("desktop");
    document.body.classList.remove("mobile");
    if (!document.body.dataset.view) document.body.dataset.view = "dial";
    applyView(state.settings?.ui);
    desktopNotifyIncoming();
  };
  if (desktopApi()) {
    activateDesktop();
    return;
  }
  window.addEventListener("pywebviewready", activateDesktop, { once: true });
  // Android WebView / mobile browser: single-view layout with bottom nav.
  // Не полагаемся на ширину окна: на Windows окно 400 px, но это desktop.
  const isMobile =
    typeof window.AndroidSip !== "undefined" ||
    /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
  if (isMobile) {
    document.body.classList.add("mobile");
    if (!document.body.dataset.view) document.body.dataset.view = "dial";
  }
}

function contactFor(number) {
  const needle = normNumber(number);
  if (!needle) return null;
  return (
    state.contacts.find((contact) => {
      const candidate = normNumber(contact.number);
      if (!candidate) return false;
      if (candidate === needle) return true;
      return (
        candidate.length >= 10 &&
        needle.length >= 10 &&
        candidate.slice(-10) === needle.slice(-10)
      );
    }) || null
  );
}

function displayName(item) {
  if (!item) return "Неизвестный";
  return item.name || contactFor(item.number)?.name || item.number || "Неизвестный";
}

/* --------------------------------------------------------------- уведомления */
function toast(text, kind = "info", timeout = 4200) {
  const element = document.createElement("div");
  element.className = `toast ${kind}`;
  element.textContent = text;
  $("#toasts").append(element);
  setTimeout(() => {
    element.style.opacity = "0";
    element.style.transform = "translateX(12px)";
    element.style.transition = "opacity .2s, transform .2s";
    setTimeout(() => element.remove(), 220);
  }, timeout);
}

async function requestNotifications() {
  if (!("Notification" in window)) return;
  if (Notification.permission === "default") {
    try {
      await Notification.requestPermission();
    } catch {
      /* пользователь отказал */
    }
  }
}

function notifyIncoming(call) {
  if (!state.settings?.ui?.notifications) return;
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  if (document.visibilityState === "visible" && document.hasFocus()) return;
  try {
    const notification = new Notification("Входящий звонок", {
      body: `${displayName(call)} · ${call.number || ""}`.trim(),
      tag: `zvonok-call-${call.id}`,
      silent: true,
    });
    notification.onclick = () => {
      window.focus();
      notification.close();
    };
  } catch {
    /* уведомления могут быть запрещены политикой */
  }
}

/* -------------------------------------------------------------------- звонок */
class Ringtone {
  constructor() {
    this.context = null;
    this.timers = new Map();
    this.volume = 0.6;
    this.enabled = true;
  }

  unlock() {
    try {
      if (!this.context) {
        const Ctor = window.AudioContext || window.webkitAudioContext;
        if (!Ctor) return;
        this.context = new Ctor();
      }
      if (this.context.state === "suspended") this.context.resume();
    } catch {
      /* нет доступа к аудио */
    }
  }

  setVolume(value) {
    this.volume = Math.max(0, Math.min(1, Number(value) || 0));
  }

  beep(frequency = 425, duration = 0.6) {
    if (!this.enabled) return;
    this.unlock();
    if (!this.context) return;
    const start = this.context.currentTime;
    const oscillator = this.context.createOscillator();
    const gain = this.context.createGain();
    const level = 0.16 * this.volume;
    oscillator.type = "sine";
    oscillator.frequency.value = frequency;
    gain.gain.setValueAtTime(0, start);
    gain.gain.linearRampToValueAtTime(level, start + 0.02);
    gain.gain.setValueAtTime(level, start + duration - 0.05);
    gain.gain.linearRampToValueAtTime(0, start + duration);
    oscillator.connect(gain).connect(this.context.destination);
    oscillator.start(start);
    oscillator.stop(start + duration + 0.03);
  }

  play(kind) {
    if (!this.enabled || this.timers.has(kind)) return;
    this.unlock();
    const period = kind === "incoming" ? 3000 : 5000;
    const tick = () => this.beep(425, kind === "incoming" ? 0.85 : 1.0);
    tick();
    this.timers.set(kind, setInterval(tick, period));
  }

  stop(kind) {
    const timer = this.timers.get(kind);
    if (timer) {
      clearInterval(timer);
      this.timers.delete(kind);
    }
  }

  stopAll() {
    [...this.timers.keys()].forEach((kind) => this.stop(kind));
  }
}

const ring = new Ringtone();

/* ------------------------------------------------------------------ модалки */
function showModal(id) {
  $(`#${id}`)?.classList.remove("hidden");
}

function hideModal(id) {
  $(`#${id}`)?.classList.add("hidden");
}

function closeOverlays() {
  hideModal("transferModal");
  hideModal("statusModal");
  hideModal("settingsModal");
  hideModal("contactModal");
}

/* -------------------------------------------------------------------- рендер */
function renderAccount() {
  const account = state.snapshot.account || {};
  const dot = $("#regDot");
  dot.className = `dot ${
    account.registered ? "ok" : account.connected ? "warn" : "off"
  }`;
  let text = "Не подключено";
  if (account.registered) {
    const sip = state.settings?.sip || {};
    const address = sip.username
      ? `${sip.username}${sip.domain ? "@" + sip.domain : ""}`
      : account.uri;
    text = `${address} · зарегистрирован`;
  } else if (account.connected) {
    text = `Не зарегистрирован${account.code ? ` · ${account.code}` : ""}`;
  } else if (account.configured) {
    text = "Отключено";
  }
  if (desktop.available) {
    const short = account.registered
      ? "Онлайн"
      : account.connected
        ? "Ошибка"
        : account.configured
          ? "Офлайн"
          : "Статус";
    text = `Статус: ${short}`;
  }
  $("#accountText").textContent = text;
  $("#accountBadge").title = [account.status, account.server].filter(Boolean).join("\n");
  $("#navStatus")?.classList.toggle("offline", !account.registered);
  const navLabel = $("#navStatusText");
  if (navLabel) {
    navLabel.textContent = account.registered
      ? "Онлайн"
      : account.connected
        ? "Онлайн…"
        : "Офлайн";
  }
  $("#navStatus").title = account.registered
    ? "Онлайн — звонки проходят. Открыть меню статуса"
    : "Офлайн — звонки не проходят. Открыть меню статуса";
  updateStatusMenu();
  $("#dialHint").textContent = state.calls.some(
    (call) => call.state === "confirmed" && call.purpose !== "consult"
  )
    ? "Новый номер → консультация"
    : "";
}

function callStateLabel(call) {
  if (isRingingIncoming(call)) return "Входящий";
  if (call.state === "calling") return "Вызов…";
  if (call.state === "early") return "Гудки…";
  if (call.state === "connecting") return "Соединение…";
  if (call.state === "confirmed") {
    if (call.held) return "Удержание";
    if (call.remoteHold) return "Абонент удерживает";
    return "Разговор";
  }
  return call.stateText || "Завершён";
}

function callCard(call) {
  const name = displayName(call);
  const incoming = isRingingIncoming(call);
  const confirmed = call.state === "confirmed";
  const consult = call.purpose === "consult";
  const parent = consult ? state.calls.find((item) => item.id === call.parentId) : null;
  const hasConsult = state.calls.some((item) => item.purpose === "consult");

  const tag = consult
    ? '<span class="tag">Консультация</span>'
    : call.transferTo
      ? `<span class="tag">→ ${esc(call.transferTo)}</span>`
      : "";

  const timer =
    confirmed && call.answeredAt
      ? `<span class="timer" data-timer-for="${call.id}">${fmtDur(
          (Date.now() - call.answeredAt) / 1000
        )}</span>`
      : "";

  let controls = "";
  if (incoming) {
    controls = `
      <div class="ctrl-wrap">
        <button class="ctrl answer" data-action="answer" title="Ответить">
          <svg class="icon"><use href="#i-phone"/></svg>
        </button>
        <span class="ctrl-label">Ответить</span>
      </div>
      <div class="ctrl-wrap">
        <button class="ctrl danger" data-action="decline" title="Отклонить">
          <svg class="icon"><use href="#i-phone-off"/></svg>
        </button>
        <span class="ctrl-label">Отклонить</span>
      </div>`;
  } else if (confirmed) {
    controls = `
      <div class="ctrl-wrap">
        <button class="ctrl ${call.muted ? "active" : ""}" data-action="mute"
                title="${call.muted ? "Включить микрофон" : "Выключить микрофон"}">
          <svg class="icon"><use href="#${call.muted ? "i-mic-off" : "i-mic"}"/></svg>
        </button>
        <span class="ctrl-label">Микрофон</span>
      </div>
      <div class="ctrl-wrap">
        <button class="ctrl ${call.held ? "active warn" : ""}" data-action="hold"
                title="${call.held ? "Снять удержание" : "Удержать"}">
          <svg class="icon"><use href="#${call.held ? "i-play" : "i-pause"}"/></svg>
        </button>
        <span class="ctrl-label">${call.held ? "Вернуть" : "Удержать"}</span>
      </div>
      <div class="ctrl-wrap">
        <button class="ctrl" data-action="transfer" title="Перевести звонок"
                ${hasConsult ? "disabled" : ""}>
          <svg class="icon"><use href="#i-transfer"/></svg>
        </button>
        <span class="ctrl-label">Перевод</span>
      </div>
      <div class="ctrl-wrap">
        <button class="ctrl ${state.openDtmf.has(call.id) ? "active" : ""}" data-action="toggle-dtmf"
                title="Клавиатура DTMF">
          <svg class="icon"><use href="#i-grid"/></svg>
        </button>
        <span class="ctrl-label">DTMF</span>
      </div>
      <div class="ctrl-wrap">
        <button class="ctrl danger" data-action="hangup" title="Завершить">
          <svg class="icon"><use href="#i-phone-off"/></svg>
        </button>
        <span class="ctrl-label">Завершить</span>
      </div>`;
  } else {
    controls = `
      <div class="ctrl-wrap">
        <button class="ctrl danger" data-action="hangup" title="Отменить">
          <svg class="icon"><use href="#i-phone-off"/></svg>
        </button>
        <span class="ctrl-label">Отменить</span>
      </div>`;
  }

  // Соединить/переключить можно только после ответа консультанта.
  const consultActions =
    consult && parent && confirmed
      ? `<div class="consult-actions">
           <button class="btn btn-primary" data-action="complete">
             <svg class="icon"><use href="#i-check"/></svg> Соединить
           </button>
           <button class="btn btn-ghost" data-action="swap">
             <svg class="icon"><use href="#i-refresh"/></svg> Переключиться
           </button>
           <button class="btn btn-danger-ghost" data-action="cancel-consult">
             <svg class="icon"><use href="#i-x"/></svg> Отменить
           </button>
         </div>`
      : "";

  const dtmfPad =
    confirmed && state.openDtmf.has(call.id)
      ? `<div class="dtmf-pad">${["1", "2", "3", "4", "5", "6", "7", "8", "9", "*", "0", "#"]
          .map(
            (digit) =>
              `<button class="dtmf-key" data-action="dtmf" data-digit="${digit}">${digit}</button>`
          )
          .join("")}</div>`
      : "";

  return `
    <div class="call-card ${incoming ? "incoming" : ""} ${call.held ? "held" : ""}"
         data-call-id="${call.id}" ${parent ? `data-parent="${parent.id}"` : ""}>
      <div class="call-head">
        <div class="avatar avatar-lg">${esc(initials(name))}</div>
        <div class="call-info">
          <div class="call-name">${esc(name)}${tag}</div>
          <div class="call-number">${esc(call.number || call.remoteUri || "")}</div>
        </div>
        <div class="call-state">
          <span class="state-badge">${esc(callStateLabel(call))}</span>
          ${timer}
        </div>
      </div>
      <div class="call-actions">${controls}</div>
      ${consultActions}
      ${dtmfPad}
    </div>`;
}

function renderDialActions() {
  const callBtn = $("#btnCall");
  const hangupBtn = $("#btnHangupDial");
  if (!callBtn || !hangupBtn) return;
  const active = state.calls.some((call) => call && !call.endedAt);
  hangupBtn.classList.toggle("hidden", !active);
}

function renderCalls() {
  const host = $("#activeCalls");
  const ids = new Set(state.calls.map((call) => call.id));
  for (const id of [...state.openDtmf]) {
    if (!ids.has(id)) state.openDtmf.delete(id);
  }
  host.innerHTML = state.calls.map(callCard).join("");
  renderDialActions();
  renderAccount();
}

function statusLabel(record) {
  if (record.status === "answered") {
    if (record.transferred && record.transferTo) return `Переведён на ${record.transferTo}`;
    return fmtDur(record.durationSec);
  }
  return STATUS_LABELS[record.status] || "Завершён";
}

function filteredHistory() {
  let items = state.history.filter((record) => record.purpose !== "consult");
  if (state.filter === "missed") {
    items = items.filter((record) =>
      ["missed", "declined", "busy", "noanswer"].includes(record.status)
    );
  } else if (state.filter === "in" || state.filter === "out") {
    items = items.filter((record) => record.direction === state.filter);
  }
  if (state.search) {
    const query = state.search.toLowerCase();
    items = items.filter((record) => {
      const contactName = contactFor(record.number)?.name || "";
      return (
        (record.name || "").toLowerCase().includes(query) ||
        (record.number || "").toLowerCase().includes(query) ||
        contactName.toLowerCase().includes(query)
      );
    });
  }
  return items.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
}

function historyItem(record) {
  const contactName = contactFor(record.number)?.name || "";
  const name = record.name || contactName;
  const title = name || record.number || "Неизвестный";
  const subtitle = name && record.number ? `<span class="item-sub">${esc(record.number)}</span>` : "";
  const missed = record.direction === "in" && record.status !== "answered";
  const icon = record.direction === "out" ? "i-out" : missed ? "i-missed" : "i-in";
  const kind = record.direction === "out" ? "out" : missed ? "missed" : "";
  const meta = `${fmtTime(record.startedAt)} · ${statusLabel(record)}`;
  return `
    <div class="list-item" data-history-id="${esc(record.id)}" data-number="${esc(record.number || "")}"
         title="Нажмите, чтобы подставить номер">
      <div class="dir-icon ${kind}"><svg class="icon"><use href="#${icon}"/></svg></div>
      <div class="item-main">
        <div class="item-title">${esc(title)}${subtitle}</div>
        <div class="item-meta ${missed ? "bad" : ""}">${esc(meta)}</div>
      </div>
      <div class="item-actions">
        <button class="icon-btn" data-action="call" title="Позвонить">
          <svg class="icon"><use href="#i-phone"/></svg>
        </button>
        <button class="icon-btn danger" data-action="delete" title="Удалить из журнала">
          <svg class="icon"><use href="#i-trash"/></svg>
        </button>
      </div>
    </div>`;
}

function emptyState(icon, title, subtitle) {
  return `
    <div class="empty">
      <div class="empty-icon"><svg class="icon"><use href="#${icon}"/></svg></div>
      <b>${esc(title)}</b>
      ${esc(subtitle)}
    </div>`;
}

function renderHistory() {
  const host = $("#listHistory");
  const items = filteredHistory();
  if (!items.length) {
    host.innerHTML =
      state.filter === "missed"
        ? emptyState("i-missed", "Пропущенных звонков нет", "Хорошая новость")
        : state.search
          ? emptyState("i-search", "Ничего не найдено", "Попробуйте другой запрос")
          : emptyState("i-clock", "Журнал пуст", "Здесь появятся входящие и исходящие звонки");
    return;
  }
  let html = "";
  let currentDay = "";
  for (const record of items.slice(0, 400)) {
    const day = dayLabel(record.startedAt || Date.now());
    if (day !== currentDay) {
      html += `<div class="day-label">${esc(day)}</div>`;
      currentDay = day;
    }
    html += historyItem(record);
  }
  host.innerHTML = html;
}

function renderContacts() {
  const host = $("#contactsInner");
  let items = [...state.contacts];
  if (state.search) {
    const query = state.search.toLowerCase();
    items = items.filter(
      (contact) =>
        (contact.name || "").toLowerCase().includes(query) ||
        (contact.number || "").toLowerCase().includes(query) ||
        (contact.note || "").toLowerCase().includes(query)
    );
  }
  items.sort((a, b) => (a.name || "").localeCompare(b.name || "", "ru"));
  if (!items.length) {
    host.innerHTML = state.search
      ? emptyState("i-search", "Ничего не найдено", "Попробуйте другой запрос")
      : emptyState("i-book", "Контактов пока нет", "Добавьте первый контакт кнопкой выше");
    return;
  }
  host.innerHTML = items
    .map(
      (contact) => `
      <div class="list-item" data-contact-id="${esc(contact.id)}" title="Открыть контакт">
        <div class="avatar">${esc(initials(contact.name || contact.number))}</div>
        <div class="item-main">
          <div class="item-title">${esc(contact.name || contact.number)}</div>
          <div class="item-meta">${esc(contact.number)}${contact.note ? ` · ${esc(contact.note)}` : ""}</div>
        </div>
        <div class="item-actions">
          <button class="icon-btn" data-action="call" title="Позвонить">
            <svg class="icon"><use href="#i-phone"/></svg>
          </button>
          <button class="icon-btn danger" data-action="delete" title="Удалить контакт">
            <svg class="icon"><use href="#i-trash"/></svg>
          </button>
        </div>
      </div>`
    )
    .join("");
}

function renderDndButton() {
  const btn = $("#btnDnd");
  if (!btn) return;
  const active = Boolean(state.settings?.ui?.dnd);
  btn.classList.toggle("active", active);
  btn.setAttribute("aria-pressed", String(active));
  btn.title = active
    ? "Не беспокоить включён — входящие отклоняются"
    : "Не беспокоить — входящие звонки отклоняются";
}

async function toggleDnd() {
  const next = !state.settings?.ui?.dnd;
  try {
    const response = await api("/api/settings", {
      method: "POST",
      body: { ui: { dnd: next } },
    });
    applyStatePayload(response);
    renderDndButton();
    toast(next ? "Не беспокоить включён" : "Не беспокоить выключен", next ? "warn" : "info");
  } catch (error) {
    toast(error.message, "error");
  }
}

function exitApp() {
  const apiDesktop = desktopApi();
  if (apiDesktop?.quit) {
    Promise.resolve(apiDesktop.quit()).catch(() => {});
    return;
  }
  if (window.AndroidSip?.exit) {
    try {
      window.AndroidSip.exit();
      return;
    } catch (error) {
      console.error("Не удалось закрыть Android-приложение", error);
    }
  }
  window.close();
}

function renderAll() {
  renderAccount();
  renderCalls();
  renderHistory();
  renderContacts();
  renderDndButton();
}

/* ------------------------------------------------------------------ события */
function applySnapshot(snapshot) {
  if (!snapshot) return;
  state.snapshot = snapshot;
  // Завершённые звонки не должны оставаться карточками в интерфейсе: Linphone
  // может прислать терминальное состояние с другим внутренним id, и тогда
  // такой звонок иначе «залипал» бы на экране.
  state.calls = (snapshot.calls || []).filter(
    (call) => call && !call.endedAt && call.state !== "disconnected"
  );
  if (snapshot.settings) {
    state.settings = snapshot.settings;
    syncAudioSettings();
    applyView(state.settings.ui);
  }
  renderCalls();
  maybeIncoming();
  maybeRingback();
  renderDialActions();
}

function applyStatePayload(payload) {
  if (!payload) return;
  if (payload.settings) {
    state.settings = payload.settings;
    syncAudioSettings();
  }
  if (payload.engineError) toast(payload.engineError, "error", 9000);
  applySnapshot(payload.snapshot);
}

function syncAudioSettings() {
  const audio = state.settings?.audio;
  const ui = state.settings?.ui || {};
  if (!audio) return;
  ring.setVolume(audio.ringVolume ?? 0.6);
  // На Android мелодию и вибрацию входящего играет нативный слой,
  // иначе поверх системного рингтона звучал бы синтезированный «гудок».
  ring.enabled =
    audio.ringEnabled !== false &&
    !ui.dnd &&
    typeof window.AndroidSip === "undefined";
  if (!ring.enabled) ring.stopAll();
}

function applyResponse(response) {
  if (!response) return;
  if (response.snapshot) applySnapshot(response.snapshot);
  if (response.devices) {
    state.snapshot.devices = response.devices;
  }
}

async function handleEvent(event) {
  if (!event) return;
  if (event.type === "snapshot") {
    applySnapshot(event.data);
    return;
  }
  if (event.type === "call_ended") {
    const record = event.data;
    if (!record || record.purpose === "consult") return;
    // Сразу убираем завершённый звонок из интерфейса и закрываем окно
    // входящего. Снимок состояния может прийти позже (или не прийти, если
    // Linphone завершил звонок с другим внутренним id), поэтому не ждём его.
    const endedId = Number(record.id);
    state.calls = state.calls.filter((call) => {
      if (call.id === endedId) return false;
      // Страховка от смены id при завершении: убираем зависший входящий
      // с тем же номером/URI, который уже завершён на стороне сервера.
      return !(
        call.direction === "in" &&
        record.direction === "in" &&
        isRingingIncoming(call) &&
        call.number === record.number &&
        call.remoteUri === record.remoteUri
      );
    });
    if (state.incomingCallId === endedId || !state.calls.some(isRingingIncoming)) {
      ring.stop("incoming");
      hideIncoming();
    }
    renderCalls();
    maybeIncoming();
    try {
      await db.put("history", record);
    } catch (error) {
      console.error("Не удалось сохранить звонок", error);
    }
    const index = state.history.findIndex((item) => item.id === record.id);
    if (index >= 0) state.history[index] = record;
    else state.history.push(record);
    renderHistory();
    if (record.status === "missed" && !document.hasFocus()) {
      toast(`Пропущенный звонок: ${record.name || record.number}`, "warn");
    }
    return;
  }
  if (event.type === "toast") {
    toast(event.data?.text || "", event.data?.kind || "info");
  }
}

/* -------------------------------------------------------------- входящие */
function showIncoming(call) {
  state.incomingCallId = call.id;
  $("#incomingName").textContent = displayName(call);
  $("#incomingNumber").textContent = call.number || call.remoteUri || "—";
  $("#incomingAvatar").textContent = initials(displayName(call));
  showModal("incomingModal");
  document.title = `📞 ${displayName(call)} — ZvonOK`;
}

function hideIncoming() {
  state.incomingCallId = null;
  hideModal("incomingModal");
  document.title = "ZvonOK — телефония Asterisk";
}

function maybeIncoming() {
  const incoming = state.calls.find(isRingingIncoming);
  if (!incoming) {
    ring.stop("incoming");
    hideIncoming();
  } else if (!state.incomingSeen.has(incoming.id)) {
    state.incomingSeen.add(incoming.id);
    if (state.settings?.ui?.dnd) {
      // DND: отклоняем внизу maybeIncoming; не показываем модалку/рингтон.
    } else {
      showIncoming(incoming);
      if (!desktop.available && state.settings?.audio?.ringEnabled !== false) {
        ring.play("incoming");
      }
    }
    if (state.settings?.ui?.autoAnswer && !state.settings?.ui?.dnd) {
      const delay = Math.max(0, Number(state.settings.ui.autoAnswerDelay) || 0) * 1000;
      const timer = setTimeout(() => {
        state.autoAnswerTimers.delete(incoming.id);
        const stillRinging = state.calls.some(
          (call) => call.id === incoming.id && isRingingIncoming(call)
        );
        if (stillRinging) answerCall(incoming.id);
      }, delay);
      state.autoAnswerTimers.set(incoming.id, timer);
    }
  } else if ($("#incomingModal").classList.contains("hidden")) {
    showIncoming(incoming);
  }

  for (const [id, timer] of state.autoAnswerTimers) {
    if (!state.calls.some((call) => call.id === id && isRingingIncoming(call))) {
      clearTimeout(timer);
      state.autoAnswerTimers.delete(id);
    }
  }
  if (state.settings?.ui?.dnd && incoming) {
    if (state.dndDeclined !== incoming.id) {
      state.dndDeclined = incoming.id;
      declineCall(incoming.id);
      toast("Режим «Не беспокоить»: входящий отклонён", "warn");
    }
  } else if (!incoming) {
    state.dndDeclined = null;
  }
  desktopNotifyIncoming();
}

function maybeRingback() {
  if (state.settings?.audio?.ringEnabled === false) {
    ring.stop("outgoing");
    return;
  }
  const early = state.calls.some(
    (call) => call.direction === "out" && call.state === "early" && !call.mediaActive
  );
  if (early) ring.play("outgoing");
  else ring.stop("outgoing");
}

/* ------------------------------------------------------------------ действия */
function resolveIncomingCallId(id) {
  if (isCallId(id)) return Number(id);
  if (isCallId(state.incomingCallId)) return Number(state.incomingCallId);
  const ringing = state.calls.find(isRingingIncoming);
  return ringing && isCallId(ringing.id) ? Number(ringing.id) : null;
}

async function answerCall(id) {
  const callId = resolveIncomingCallId(id);
  if (callId === null) {
    hideIncoming();
    toast("Входящий звонок уже завершён", "warn");
    return;
  }
  ring.stop("incoming");
  hideIncoming();
  try {
    const response = await api(`/api/call/${callId}/answer`, { method: "POST" });
    applyResponse(response);
  } catch (error) {
    toast(error.message, "error");
  }
}

async function declineCall(id) {
  const callId = resolveIncomingCallId(id);
  if (callId === null) {
    hideIncoming();
    toast("Входящий звонок уже завершён", "warn");
    return;
  }
  ring.stop("incoming");
  hideIncoming();
  try {
    const response = await api(`/api/call/${callId}/decline`, { method: "POST" });
    applyResponse(response);
  } catch (error) {
    toast(error.message, "error");
  }
}

async function hangupCall(id) {
  const call = state.calls.find((item) => item.id === id);
  try {
    const url =
      call?.purpose === "consult"
        ? `/api/call/${id}/cancel-consult`
        : `/api/call/${id}/hangup`;
    const response = await api(url, { method: "POST" });
    applyResponse(response);
  } catch (error) {
    toast(error.message, "error");
  }
}

async function toggleHold(id) {
  const call = state.calls.find((item) => item.id === id);
  if (!call) return;
  try {
    const response = await api(`/api/call/${id}/hold`, {
      method: "POST",
      body: { hold: !call.held },
    });
    applyResponse(response);
  } catch (error) {
    toast(error.message, "error");
  }
}

async function toggleMute(id) {
  const call = state.calls.find((item) => item.id === id);
  if (!call) return;
  try {
    const response = await api(`/api/call/${id}/mute`, {
      method: "POST",
      body: { mute: !call.muted },
    });
    applyResponse(response);
  } catch (error) {
    toast(error.message, "error");
  }
}

async function sendDtmf(id, digits) {
  try {
    await api(`/api/call/${id}/dtmf`, { method: "POST", body: { digits } });
  } catch (error) {
    toast(error.message, "error");
  }
}

function hangupActiveCall() {
  const call =
    [...state.calls].reverse().find((item) => item && !item.endedAt) ||
    (isCallId(state.incomingCallId)
      ? state.calls.find((item) => item.id === Number(state.incomingCallId))
      : null);
  if (!call) {
    toast("Нет активного звонка", "warn");
    return;
  }
  hangupCall(call.id);
}

function setDial(value) {
  const input = $("#dialInput");
  input.value = value || "";
  if (!input.readOnly) {
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }
}

async function callNumber(number) {
  const target = String(number || "").trim();
  if (!target) {
    const di = $("#dialInput"); if (!di.readOnly) di.focus();
    return;
  }
  const account = state.snapshot.account || {};
  if (!account.configured) {
    toast("Сначала настройте подключение к Asterisk", "warn");
    openSettings();
    return;
  }
  if (!account.connected) {
    toast("Вы офлайн — звонки не проходят. Проверьте настройки подключения", "warn");
    openSettings();
    return;
  }
  if (state.calls.some(isRingingIncoming)) {
    toast("Сначала ответьте или отклоните входящий звонок", "warn");
    return;
  }
  if (state.calls.some((call) => call.purpose === "consult")) {
    toast("Сначала завершите консультацию или соедините абонентов", "warn");
    return;
  }
  const connecting = state.calls.find((call) =>
    ["calling", "early", "connecting"].includes(call.state)
  );
  if (connecting) {
    toast("Дождитесь ответа или завершите текущий вызов", "warn");
    return;
  }

  const active = state.calls.find((call) => call.state === "confirmed");
  try {
    if (active) {
      const response = await api(`/api/call/${active.id}/transfer`, {
        method: "POST",
        body: { number: target, mode: "attended" },
      });
      applyResponse(response);
      toast(`Текущий звонок на удержании. Набираем ${target}`, "info");
    } else {
      const response = await api("/api/call", {
        method: "POST",
        body: { number: target },
      });
      applyResponse(response);
    }
    $("#dialInput").value = "";
  } catch (error) {
    toast(error.message, "error");
  }
}

function openTransfer(callId) {
  const call = state.calls.find((item) => item.id === callId);
  if (!call) return;
  state.transferCallId = callId;
  $("#transferSubtitle").textContent = `${displayName(call)} · ${call.number || ""}`;
  // Если номер уже набран в основном поле, сразу подставляем его в перевод.
  $("#transferNumber").value = $("#dialInput").value.trim();
  showModal("transferModal");
  setTimeout(() => $("#transferNumber").focus(), 60);
}

async function doTransfer(mode) {
  const number = $("#transferNumber").value.trim();
  if (!number) {
    toast("Введите номер для перевода", "warn");
    $("#transferNumber").focus();
    return;
  }
  const callId = state.transferCallId;
  if (!isCallId(callId)) {
    toast("Звонок для перевода не выбран", "warn");
    return;
  }
  try {
    const response = await api(`/api/call/${callId}/transfer`, {
      method: "POST",
      body: { number, mode },
    });
    applyResponse(response);
    hideModal("transferModal");
    toast(
      mode === "blind" ? "Перевод выполняется…" : "Набираем абонента для консультации…",
      "info"
    );
  } catch (error) {
    toast(error.message, "error");
  }
}

async function completeTransfer(callId, parentId) {
  try {
    const response = await api(`/api/call/${parentId}/complete-transfer`, {
      method: "POST",
      body: { targetCallId: callId },
    });
    applyResponse(response);
    toast("Соединяем абонентов…", "success");
  } catch (error) {
    toast(error.message, "error");
  }
}

async function cancelConsult(callId) {
  try {
    const response = await api(`/api/call/${callId}/cancel-consult`, { method: "POST" });
    applyResponse(response);
    toast("Консультация отменена, возвращаемся к звонку", "info");
  } catch (error) {
    toast(error.message, "error");
  }
}

async function swapCalls(callId, parentId) {
  try {
    const response = await api(`/api/call/${callId}/swap`, {
      method: "POST",
      body: { otherCallId: parentId },
    });
    applyResponse(response);
  } catch (error) {
    toast(error.message, "error");
  }
}

/* ------------------------------------------------------------------ история */
async function syncHistory() {
  if (state.syncBusy) return;
  state.syncBusy = true;
  try {
    const since = (await db.getMeta("historySyncedAt", 0)) || 0;
    const data = await api(`/api/history?since=${since}&limit=1000`);
    if (data.items?.length) {
      await db.bulkPut("history", data.items);
      state.history = await db.getAll("history");
      renderHistory();
    }
    await db.setMeta("historySyncedAt", data.now || Date.now());
  } catch (error) {
    console.warn("Не удалось синхронизировать журнал", error);
  } finally {
    state.syncBusy = false;
  }
}

async function deleteHistoryRecord(id) {
  try {
    await db.remove("history", id);
    state.history = state.history.filter((record) => record.id !== id);
    renderHistory();
    toast("Запись удалена из журнала", "info");
  } catch (error) {
    toast(error.message, "error");
  }
}

async function clearHistory() {
  if (!state.history.length) {
    toast("Журнал уже пуст", "info");
    return;
  }
  if (!confirm("Очистить весь журнал звонков? Это действие нельзя отменить.")) return;
  try {
    await db.clear("history");
    await db.setMeta("historySyncedAt", Date.now());
    state.history = [];
    renderHistory();
    toast("Журнал очищен", "success");
  } catch (error) {
    toast(error.message, "error");
  }
}

/* ------------------------------------------------------------------ контакты */
function openContact(contact = null) {
  state.editingContactId = contact?.id || null;
  $("#contactModalTitle").textContent = contact ? "Контакт" : "Новый контакт";
  $("#contactName").value = contact?.name || "";
  $("#contactNumber").value = contact?.number || "";
  $("#contactNote").value = contact?.note || "";
  $("#btnDeleteContact").classList.toggle("hidden", !contact);
  showModal("contactModal");
  setTimeout(() => $("#contactName").focus(), 60);
}

async function saveContact(event) {
  event.preventDefault();
  const name = $("#contactName").value.trim();
  const number = $("#contactNumber").value.trim();
  const note = $("#contactNote").value.trim();
  if (!number) {
    toast("Укажите номер", "warn");
    $("#contactNumber").focus();
    return;
  }
  const existing = state.editingContactId
    ? state.contacts.find((contact) => contact.id === state.editingContactId)
    : null;
  const contact = {
    id: existing?.id || uid(),
    name: name || number,
    number,
    note,
    createdAt: existing?.createdAt || Date.now(),
  };
  try {
    await db.put("contacts", contact);
    const index = state.contacts.findIndex((item) => item.id === contact.id);
    if (index >= 0) state.contacts[index] = contact;
    else state.contacts.push(contact);
    renderContacts();
    renderCalls();
    renderHistory();
    hideModal("contactModal");
    toast("Контакт сохранён", "success");
  } catch (error) {
    toast(error.message, "error");
  }
}

async function deleteContact(contact) {
  if (!contact) return;
  if (!confirm(`Удалить контакт «${contact.name || contact.number}»?`)) return;
  try {
    await db.remove("contacts", contact.id);
    state.contacts = state.contacts.filter((item) => item.id !== contact.id);
    renderContacts();
    renderCalls();
    renderHistory();
    hideModal("contactModal");
    toast("Контакт удалён", "info");
  } catch (error) {
    toast(error.message, "error");
  }
}

/* ------------------------------------------------------------------ настройки */
function fillDeviceSelect(select, devices, selected, emptyLabel) {
  const options = [`<option value="-1">${esc(emptyLabel)}</option>`];
  for (const device of devices) {
    options.push(
      `<option value="${device.id}">${esc(device.name)}${
        device.driver ? ` · ${esc(device.driver)}` : ""
      }</option>`
    );
  }
  if (selected >= 0 && !devices.some((device) => device.id === selected)) {
    options.push(`<option value="${selected}">Устройство #${selected}</option>`);
  }
  select.innerHTML = options.join("");
  select.value = String(selected >= 0 ? selected : -1);
}

function updateSettingsStatus() {
  const account = state.snapshot.account || {};
  const element = $("#settingsStatus");
  element.className = `settings-status ${
    account.registered ? "ok" : account.connected ? "warn" : ""
  }`;
  if (account.registered) {
    element.textContent = `Подключено: ${account.uri} · ${account.server}`;
  } else if (account.connected) {
    element.textContent = `Не зарегистрирован: ${account.status}${
      account.code ? ` (${account.code})` : ""
    }`;
  } else if (account.configured) {
    element.textContent = "Отключено. Нажмите «Сохранить и подключиться».";
  } else {
    element.textContent = "Подключение не настроено";
  }
}

function updateStatusMenu() {
  const dot = $("#statusMenuDot");
  if (!dot) return;
  const account = state.snapshot.account || {};
  const configured = Boolean(account.configured);
  const connected = Boolean(account.connected);
  const registered = Boolean(account.registered);

  dot.className = `dot ${registered ? "ok" : connected ? "warn" : "off"}`;
  let stateLabel = "Офлайн";
  let detail = configured
    ? "Звонки не проходят"
    : "Сначала укажите SIP-сервер в настройках";
  if (registered) {
    stateLabel = "Онлайн";
    detail = [account.status || "Зарегистрирован", account.server].filter(Boolean).join(" · ");
  } else if (connected) {
    stateLabel = "Подключение…";
    detail = account.status || "Ожидание регистрации";
  }
  $("#statusMenuState").textContent = stateLabel;
  $("#statusMenuDetail").textContent = detail;

  const online = $("#btnGoOnline");
  const offline = $("#btnGoOffline");
  const settings = $("#btnStatusSettings");
  if (online) {
    online.classList.toggle("active", registered);
    online.disabled = state.statusBusy || registered || !configured;
    online.setAttribute("aria-pressed", String(registered));
  }
  if (offline) {
    offline.classList.toggle("active", !connected);
    offline.disabled = state.statusBusy || !connected;
    offline.setAttribute("aria-pressed", String(!connected));
  }
  if (settings) settings.disabled = state.statusBusy;
}

function openStatusMenu() {
  if (!state.settings) {
    toast("Статус ещё загружается", "warn");
    return;
  }
  updateStatusMenu();
  showModal("statusModal");
}

async function setConnectionMode(online) {
  if (state.statusBusy) return;
  const account = state.snapshot.account || {};
  if (online && !account.configured) {
    hideModal("statusModal");
    toast("Сначала настройте подключение к Asterisk", "warn");
    openSettings();
    return;
  }
  state.statusBusy = true;
  updateStatusMenu();
  try {
    const payload = await api(online ? "/api/connect" : "/api/disconnect", {
      method: "POST",
    });
    applyStatePayload(payload);
    hideModal("statusModal");
    const registered = Boolean(payload?.snapshot?.account?.registered);
    toast(
      online
        ? registered
          ? "Онлайн — звонки разрешены"
          : "Подключение… ожидаем регистрацию на Asterisk"
        : "Офлайн — звонки не проходят",
      online && !registered ? "warn" : online ? "info" : "warn"
    );
  } catch (error) {
    toast(error.message, "error");
  } finally {
    state.statusBusy = false;
    updateStatusMenu();
  }
}

function openSettings() {
  const settings = state.settings;
  if (!settings) {
    toast("Настройки ещё загружаются", "warn");
    return;
  }
  const sip = settings.sip || {};
  $("#setHost").value = sip.host || "";
  $("#setPort").value = sip.port || 5060;
  $("#setTransport").value = sip.transport || "udp";
  $("#setUser").value = sip.username || "";
  $("#setAuthId").value = sip.authId || "";
  $("#setPassword").value = "";
  $("#setPassword").placeholder = sip.hasPassword ? "•••••••• (не менять)" : "Пароль";
  $("#setDomain").value = sip.domain || "";
  $("#setDisplay").value = sip.displayName || "";
  $("#setLocalPort").value = sip.localPort || 0;

  const devices = state.snapshot.devices?.items || [];
  const noAudio = Boolean(state.snapshot.devices?.nullAudio);
  $("#audioWarning").classList.toggle("hidden", !noAudio);
  $("#setMic").disabled = noAudio;
  const audio = settings.audio || {};
  fillDeviceSelect(
    $("#setMic"),
    devices.filter((device) => device.inputs > 0),
    Number(audio.inputDevice ?? -1),
    "Микрофон по умолчанию"
  );
  fillDeviceSelect(
    $("#setSpk"),
    devices.filter((device) => device.outputs > 0),
    Number(audio.outputDevice ?? -1),
    "Динамик по умолчанию"
  );

  const volume = Math.round((audio.ringVolume ?? 0.6) * 100);
  $("#setRingVolume").value = String(volume);
  $("#ringVolumeLabel").textContent = `${volume}%`;
  $("#setRingEnabled").checked = audio.ringEnabled !== false;

  const ui = settings.ui || {};
  const accent = /^#[0-9a-fA-F]{6}$/.test(ui.accentColor || "")
    ? ui.accentColor
    : "#38bdf8";
  const percent = opacityPercent(ui.opacity ?? 1);
  $("#setAccentColor").value = accent;
  for (const dot of $$("#accentColors .color-dot")) {
    dot.classList.toggle("active", dot.dataset.color.toLowerCase() === accent.toLowerCase());
  }
  $("#setOpacity").value = String(percent);
  $("#opacityLabel").textContent = `${percent}%`;
  $("#setStartWithWindows").checked = Boolean(ui.startWithWindows);
  $("#setShowOnIncoming").checked = ui.showOnIncoming !== false;
  $("#setAutoAnswer").checked = Boolean(ui.autoAnswer);
  $("#setAutoAnswerDelay").value = ui.autoAnswerDelay ?? 2;
  $("#setNotifications").checked = ui.notifications !== false;

  updateSettingsStatus();
  showModal("settingsModal");
}

async function saveSettings(event) {
  event.preventDefault();
  const sip = {
    host: $("#setHost").value.trim(),
    port: Number($("#setPort").value || 5060),
    transport: $("#setTransport").value,
    username: $("#setUser").value.trim(),
    authId: $("#setAuthId").value.trim(),
    domain: $("#setDomain").value.trim(),
    displayName: $("#setDisplay").value.trim(),
    localPort: Number($("#setLocalPort").value || 0),
  };
  const password = $("#setPassword").value;
  if (password) sip.password = password;

  const audio = {
    inputDevice: Number($("#setMic").value),
    outputDevice: Number($("#setSpk").value),
    ringVolume: Number($("#setRingVolume").value) / 100,
    ringEnabled: $("#setRingEnabled").checked,
  };
  const ui = {
    autoAnswer: $("#setAutoAnswer").checked,
    autoAnswerDelay: Number($("#setAutoAnswerDelay").value || 0),
    notifications: $("#setNotifications").checked,
    accentColor: $("#setAccentColor").value,
    opacity: Number($("#setOpacity").value) / 100,
    startWithWindows: $("#setStartWithWindows").checked,
    showOnIncoming: $("#setShowOnIncoming").checked,
  };

  try {
    const response = await api("/api/settings", {
      method: "POST",
      body: { sip, audio, ui },
    });
    applyStatePayload(response);
    hideModal("settingsModal");
    if (sip.host && sip.username) {
      toast("Настройки сохранены. Подключаемся к Asterisk…", "success");
    } else {
      toast("Настройки сохранены. Подключение не настроено.", "info");
    }
  } catch (error) {
    toast(error.message, "error");
  }
}

async function refreshDevices() {
  try {
    const response = await api("/api/devices");
    if (response.devices) {
      state.snapshot.devices = response.devices;
      openSettings();
      toast("Список аудиоустройств обновлён", "info");
    }
  } catch (error) {
    toast(error.message, "error");
  }
}

async function disconnectAccount() {
  try {
    const response = await api("/api/disconnect", { method: "POST" });
    applyStatePayload(response);
    hideModal("settingsModal");
    toast("Отключено от Asterisk", "info");
  } catch (error) {
    toast(error.message, "error");
  }
}

/* -------------------------------------------------------------------- таймер */
function updateTimers() {
  for (const element of $$("[data-timer-for]")) {
    const id = Number(element.dataset.timerFor);
    const call = state.calls.find((item) => item.id === id);
    if (call?.answeredAt) {
      element.textContent = fmtDur((Date.now() - call.answeredAt) / 1000);
    }
  }
}

/* --------------------------------------------------------------------- init */
function buildKeypad() {
  $("#keypad").innerHTML = KEYPAD.map(
    ([digit, letters]) =>
      `<button class="key" type="button" data-key="${digit}">
         <b>${digit}</b><small>${letters}</small>
       </button>`
  ).join("");
}

function bindEvents() {
  $("#keypad").addEventListener("click", (event) => {
    const button = event.target.closest("[data-key]");
    if (!button) return;
    const input = $("#dialInput");
    input.value += button.dataset.key;
    if (!input.readOnly) input.focus();
  });

  $("#btnBackspace").addEventListener("click", () => {
    const input = $("#dialInput");
    input.value = input.value.slice(0, -1);
    if (!input.readOnly) input.focus();
  });

  // Android/WebView: клавиатура закрывает кнопку вызова на части устройств.
  // На мобильном приложении номер набирается экранной клавиатурой.
  const dialInput = $("#dialInput");
  const isAndroidApp = typeof window.AndroidSip !== "undefined";
  if (isAndroidApp) {
    dialInput.readOnly = true;
    dialInput.setAttribute("inputmode", "none");
    dialInput.addEventListener("focus", (e) => {
      e.preventDefault();
      dialInput.blur();
    });
    dialInput.addEventListener("pointerdown", (e) => {
      // Не даём открыть системную клавиатуру, но оставляем тап без побочных эффектов.
      e.preventDefault();
    });
  }

  $("#btnCall").addEventListener("click", () => callNumber($("#dialInput").value));
  $("#btnHangupDial").addEventListener("click", hangupActiveCall);

  $("#dialInput").addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      callNumber($("#dialInput").value);
    }
  });

  $("#btnAnswer").addEventListener("click", () => answerCall(state.incomingCallId));
  $("#btnDecline").addEventListener("click", () => declineCall(state.incomingCallId));

  $("#btnBlindTransfer").addEventListener("click", () => doTransfer("blind"));
  $("#btnAttendedTransfer").addEventListener("click", () => doTransfer("attended"));
  $("#transferNumber").addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      doTransfer("blind");
    }
  });

  $("#btnSettings").addEventListener("click", openSettings);
  $("#accountBadge").addEventListener("click", openStatusMenu);
  $("#btnDnd").addEventListener("click", toggleDnd);
  $("#btnExit")?.addEventListener("click", exitApp);
  $("#btnGoOnline").addEventListener("click", () => setConnectionMode(true));
  $("#btnGoOffline").addEventListener("click", () => setConnectionMode(false));
  $("#btnStatusSettings").addEventListener("click", () => {
    hideModal("statusModal");
    openSettings();
  });
  $("#settingsForm").addEventListener("submit", saveSettings);
  $("#btnDisconnect").addEventListener("click", disconnectAccount);
  $("#btnRefreshDevices").addEventListener("click", refreshDevices);
  $("#btnTestRing").addEventListener("click", () => {
    ring.unlock();
    ring.beep(425, 0.7);
    setTimeout(() => ring.beep(620, 0.5), 220);
  });
  $("#setRingVolume").addEventListener("input", (event) => {
    $("#ringVolumeLabel").textContent = `${event.target.value}%`;
    ring.setVolume(Number(event.target.value) / 100);
  });

  const previewView = () => ({
    accentColor: $("#setAccentColor").value,
    opacity: Number($("#setOpacity").value) / 100,
  });
  for (const dot of $$("#accentColors .color-dot")) {
    dot.addEventListener("click", () => {
      $("#setAccentColor").value = dot.dataset.color;
      for (const item of $$("#accentColors .color-dot")) {
        item.classList.toggle("active", item === dot);
      }
      applyView(previewView());
    });
  }
  $("#setAccentColor").addEventListener("input", () => {
    for (const item of $$("#accentColors .color-dot")) {
      item.classList.toggle(
        "active",
        item.dataset.color.toLowerCase() === $("#setAccentColor").value.toLowerCase()
      );
    }
    applyView(previewView());
  });
  $("#setOpacity").addEventListener("input", (event) => {
    $("#opacityLabel").textContent = `${event.target.value}%`;
    applyView(previewView());
  });

  $("#contactForm").addEventListener("submit", saveContact);
  $("#btnAddContact").addEventListener("click", () => openContact(null));
  $("#btnDeleteContact").addEventListener("click", () => {
    const contact = state.contacts.find((item) => item.id === state.editingContactId);
    deleteContact(contact);
  });

  $("#btnClearHistory").addEventListener("click", clearHistory);

  for (const button of $$("[data-close]")) {
    button.addEventListener("click", () => hideModal(button.dataset.close));
  }

  for (const modal of $$(".modal")) {
    modal.addEventListener("mousedown", (event) => {
      if (event.target !== modal) return;
      if (modal.id === "incomingModal") return;
      modal.classList.add("hidden");
    });
  }

  const setTab = (tabName) => {
    state.tab = tabName;
    for (const item of $$(".tab")) {
      item.classList.toggle("active", item.dataset.tab === tabName);
    }
    $("#listHistory").classList.toggle("hidden", tabName !== "history");
    $("#listContacts").classList.toggle("hidden", tabName !== "contacts");
    $("#historyFilters").classList.toggle("hidden", tabName !== "history");
    $("#btnClearHistory").classList.toggle("hidden", tabName !== "history");
    $("#searchInput").value = "";
    state.search = "";
    if (tabName === "contacts") renderContacts();
    else renderHistory();
  };

  for (const tab of $$(".tab")) {
    tab.addEventListener("click", () => setTab(tab.dataset.tab));
  }

  for (const button of $$("#desktopNav [data-view]")) {
    button.addEventListener("click", () => {
      const view = button.dataset.view;
      if (view === "status") {
        openStatusMenu();
        return;
      }
      document.body.dataset.view = view;
      for (const item of $$("#desktopNav [data-view]")) {
        item.classList.toggle("active", item === button);
      }
      if (view === "contacts") setTab("contacts");
      if (view === "list") setTab("history");
    });
  }

  for (const chip of $$(".chip")) {
    chip.addEventListener("click", () => {
      state.filter = chip.dataset.filter;
      for (const item of $$(".chip")) item.classList.toggle("active", item === chip);
      renderHistory();
    });
  }

  $("#searchInput").addEventListener("input", (event) => {
    state.search = event.target.value.trim();
    renderHistory();
    renderContacts();
  });

  $("#activeCalls").addEventListener("click", async (event) => {
    const button = event.target.closest("[data-action]");
    if (!button) return;
    const card = button.closest("[data-call-id]");
    if (!card) return;
    const id = Number(card.dataset.callId);
    const parentId = Number(card.dataset.parent);
    const action = button.dataset.action;

    if (action === "answer") return answerCall(id);
    if (action === "decline") return declineCall(id);
    if (action === "hangup") return hangupCall(id);
    if (action === "hold") return toggleHold(id);
    if (action === "mute") return toggleMute(id);
    if (action === "transfer") return openTransfer(id);
    if (action === "toggle-dtmf") {
      if (state.openDtmf.has(id)) state.openDtmf.delete(id);
      else state.openDtmf.add(id);
      renderCalls();
      return;
    }
    if (action === "dtmf") return sendDtmf(id, button.dataset.digit);
    if (action === "complete") return completeTransfer(id, parentId);
    if (action === "cancel-consult") return cancelConsult(id);
    if (action === "swap") return swapCalls(id, parentId);
  });

  $("#listHistory").addEventListener("click", async (event) => {
    const row = event.target.closest(".list-item");
    if (!row) return;
    const id = row.dataset.historyId;
    const number = row.dataset.number;
    const button = event.target.closest("[data-action]");
    if (button?.dataset.action === "call") {
      event.stopPropagation();
      return callNumber(number);
    }
    if (button?.dataset.action === "delete") {
      event.stopPropagation();
      return deleteHistoryRecord(id);
    }
    setDial(number);
  });

  $("#listHistory").addEventListener("dblclick", (event) => {
    const row = event.target.closest(".list-item");
    if (row) callNumber(row.dataset.number);
  });

  $("#listContacts").addEventListener("click", async (event) => {
    const row = event.target.closest(".list-item");
    if (!row) return;
    const contact = state.contacts.find((item) => item.id === row.dataset.contactId);
    if (!contact) return;
    const button = event.target.closest("[data-action]");
    if (button?.dataset.action === "call") {
      event.stopPropagation();
      return callNumber(contact.number);
    }
    if (button?.dataset.action === "delete") {
      event.stopPropagation();
      return deleteContact(contact);
    }
    openContact(contact);
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      closeOverlays();
      return;
    }
    if (event.target.closest("input, select, textarea")) return;
    if (/^[0-9*#+]$/.test(event.key)) {
      const input = $("#dialInput");
      input.value += event.key;
      if (!input.readOnly) input.focus();
    }
  });

  document.addEventListener(
    "click",
    () => {
      ring.unlock();
      requestNotifications();
    },
    { once: true }
  );
}

/* ------------------------------------------------- Android: окно входящего */
// MainActivity вызывает эти функции при возврате из фона / full-screen intent,
// чтобы не потерять входящий звонок, пока WebView был приостановлен.
window.__zvonokRefresh = async () => {
  try {
    applyStatePayload(await api("/api/state"));
  } catch (error) {
    console.error("Не удалось обновить состояние", error);
  }
};

window.__zvonokAnswerIncoming = async (id) => {
  await window.__zvonokRefresh();
  const call =
    state.calls.find((item) => item.id === Number(id)) ||
    state.calls.find(isRingingIncoming);
  if (call) await answerCall(call.id);
};

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) window.__zvonokRefresh?.();
});

async function boot() {
  initDesktop();
  buildKeypad();
  bindEvents();
  try {
    await db.init();
    state.history = await db.getAll("history");
    state.contacts = await db.getAll("contacts");
  } catch (error) {
    console.error("IndexedDB недоступен", error);
    toast("Не удалось открыть локальное хранилище браузера", "error", 8000);
  }

  renderHistory();
  renderContacts();

  try {
    const payload = await api("/api/state");
    applyStatePayload(payload);
  } catch (error) {
    toast(`Сервер недоступен: ${error.message}`, "error", 9000);
  }

  await syncHistory();

  connectLive({
    onEvent: handleEvent,
    onStatus: (status) => {
      if (status === "online") syncHistory();
    },
  });

  setInterval(updateTimers, 500);
  setInterval(syncHistory, 60_000);
}

boot();
