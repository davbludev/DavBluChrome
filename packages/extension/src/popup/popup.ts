import { DEFAULT_CURSOR_IDLE_TIMEOUT_MS, DEFAULT_PORT } from '@davblu/chrome-shared';
import type { ActionLogEntry, CursorSettings } from '@davblu/chrome-shared';

interface PopupState {
  connected: boolean;
  browserName: string;
  browserId: string;
  port: number;
  token: string;
  paused: boolean;
  cursorSettings: CursorSettings;
  attachedTabs: Array<{ tabId: number; title: string; url: string }>;
  recentActions: ActionLogEntry[];
  nativeHostStatus: string;
  lastError?: string;
}

function get<T extends HTMLElement = HTMLElement>(id: string) {
  return document.getElementById(id) as T;
}

const pause = get<HTMLButtonElement>('pause');
const visible = get<HTMLInputElement>('visible');
const showHud = get<HTMLInputElement>('showHud');
const showEdgeGlow = get<HTMLInputElement>('showEdgeGlow');
const showTabTitle = get<HTMLInputElement>('showTabTitle');
const idleTimeout = get<HTMLInputElement>('idleTimeout');
const bridge = get<HTMLFormElement>('bridge');
const port = get<HTMLInputElement>('port');
const token = get<HTMLInputElement>('token');
const save = get<HTMLButtonElement>('save');
const start = get<HTMLButtonElement>('start');
const settings = get<HTMLDetailsElement>('settings');
const notice = get('notice');
let state: PopupState | undefined;
let revision = 0;
let editing = false;
let pausing = false;
let updating = false;
let saving = false;
let pollError = false;
const detaching = new Set<number>();

function feedback(message: string, error = false) {
  notice.hidden = !message;
  notice.textContent = message;
  notice.classList.toggle('error', error);
  pollError = false;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function rowText(title: string, subtitle: string) {
  const block = document.createElement('div');
  block.className = 'rowText';
  const heading = document.createElement('strong');
  heading.textContent = title;
  const line = document.createElement('small');
  line.textContent = subtitle;
  block.append(heading, line);
  block.title = title + '\n' + subtitle;
  return block;
}

function list(id: string, rows: HTMLLIElement[], empty: string) {
  if (!rows.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = empty;
    rows.push(li);
  }
  get(id).replaceChildren(...rows);
}

function renderTabs(tabs: PopupState['attachedTabs']) {
  get('count').textContent = String(tabs.length);
  list('tabs', tabs.map(tab => {
    const li = document.createElement('li');
    const button = document.createElement('button');
    button.textContent = 'Detach';
    button.disabled = detaching.has(tab.tabId);
    button.setAttribute('aria-label', 'Detach ' + (tab.title || tab.url));
    button.addEventListener('click', async () => {
      button.disabled = true;
      detaching.add(tab.tabId);
      await send({ type: 'DETACH_TAB', tabId: tab.tabId });
      detaching.delete(tab.tabId);
      button.disabled = false;
      await refresh();
    });
    li.append(rowText(tab.title || 'Untitled tab', tab.url), button);
    return li;
  }), 'No tabs attached');
}

function renderActions(actions: ActionLogEntry[]) {
  const recent = [...actions].sort((a, b) => b.timestamp - a.timestamp).slice(0, 8);
  list('activity', recent.map(action => {
    const li = document.createElement('li');
    const dot = document.createElement('i');
    dot.className = 'dot';
    dot.style.color = action.agentColor || '#38bdf8';
    dot.title = action.agentName;
    const status = document.createElement('span');
    status.className = 'state ' + action.status;
    status.textContent = action.status === 'ok' ? 'Done' : action.status === 'running' ? 'Running' : 'Error';
    const description = rowText(action.command, action.error || action.summary);
    description.title = action.agentName + ' · ' + new Date(action.timestamp).toLocaleTimeString() + '\n' + description.title;
    li.append(dot, description, status);
    return li;
  }), 'No activity yet');
}

function renderPause(paused: boolean) {
  pause.classList.toggle('resume', paused);
  get('pauseLabel').textContent = paused ? 'RESUME AGENT' : 'STOP AGENT';
  pause.disabled = pausing;
}

function connection(connected: boolean) {
  get('connection').classList.toggle('online', connected);
  get('status').textContent = connected ? 'Connected' : 'Offline';
}

function renderIdleTimeout({ idleTimeoutMs = DEFAULT_CURSOR_IDLE_TIMEOUT_MS }: CursorSettings) {
  idleTimeout.value = String(idleTimeoutMs / 1000);
}

function render(next: PopupState) {
  const previous = state;
  state = next;
  connection(next.connected);
  get('browser').textContent = next.browserName;
  get('browser').title = next.browserId;
  if (!pausing) renderPause(next.paused);
  if (!updating) {
    visible.checked = next.cursorSettings.visible;
    showHud.checked = next.cursorSettings.showHud;
    showEdgeGlow.checked = next.cursorSettings.showEdgeGlow !== false;
    showTabTitle.checked = next.cursorSettings.showTabTitle !== false;
    visible.disabled = showHud.disabled = showEdgeGlow.disabled = showTabTitle.disabled = false;
  }
  if (document.activeElement !== idleTimeout) renderIdleTimeout(next.cursorSettings);
  idleTimeout.disabled = false;
  if (!editing && !saving) {
    port.value = String(next.port || DEFAULT_PORT);
    token.value = next.token || '';
  }
  port.disabled = token.disabled = save.disabled = saving;
  get('native').textContent = 'Native host · ' + (next.nativeHostStatus || 'Unknown');
  get('lastError').textContent = next.lastError || '';
  get('lastError').hidden = !next.lastError;
  if (JSON.stringify(previous?.attachedTabs) !== JSON.stringify(next.attachedTabs)) renderTabs(next.attachedTabs);
  if (JSON.stringify(previous?.recentActions) !== JSON.stringify(next.recentActions)) renderActions(next.recentActions);
}

async function refresh() {
  const request = ++revision;
  try {
    const next = await chrome.runtime.sendMessage({ type: 'GET_POPUP_STATE' });
    if (request !== revision) return;
    if (!next?.cursorSettings) throw new Error(next?.error || 'Background worker unavailable');
    if (pollError) feedback('');
    render(next);
  } catch (err) {
    if (request !== revision) return;
    connection(false);
    feedback(errorMessage(err), true);
    pollError = true;
  }
}

async function send(message: Record<string, unknown>) {
  ++revision;
  feedback('');
  try {
    const response = await chrome.runtime.sendMessage(message);
    if (response?.ok === false || response?.error) throw new Error(response.error || 'Request failed');
    return true;
  } catch (err) {
    feedback(errorMessage(err), true);
    return false;
  }
}

pause.addEventListener('click', async () => {
  if (!state || pausing) return;
  const paused = !state.paused;
  pausing = true;
  renderPause(paused);
  const ok = await send({ type: 'USER_TOGGLE_PAUSE', paused });
  pausing = false;
  if (ok) state.paused = paused;
  renderPause(state.paused);
  await refresh();
});

async function updateCursor() {
  if (!state || updating) return;
  updating = true;
  visible.disabled = showHud.disabled = showEdgeGlow.disabled = showTabTitle.disabled = true;
  const settings = {
    visible: visible.checked,
    showHud: showHud.checked,
    showEdgeGlow: showEdgeGlow.checked,
    showTabTitle: showTabTitle.checked,
  };
  const ok = await send({ type: 'UPDATE_CURSOR_SETTINGS', settings });
  updating = false;
  if (ok) state.cursorSettings = { ...state.cursorSettings, ...settings };
  render(state);
  await refresh();
}
visible.addEventListener('change', updateCursor);
showHud.addEventListener('change', updateCursor);
showEdgeGlow.addEventListener('change', updateCursor);
showTabTitle.addEventListener('change', updateCursor);

idleTimeout.addEventListener('change', async () => {
  if (!state) return;
  const seconds = idleTimeout.valueAsNumber;
  if (!Number.isFinite(seconds)) return renderIdleTimeout(state.cursorSettings);
  const settings = { idleTimeoutMs: Math.round(Math.min(300, Math.max(0, seconds)) * 1000) };
  renderIdleTimeout({ ...state.cursorSettings, ...settings });
  const ok = await send({ type: 'UPDATE_CURSOR_SETTINGS', settings });
  if (ok) state.cursorSettings = { ...state.cursorSettings, ...settings };
  else renderIdleTimeout(state.cursorSettings);
  await refresh();
});

settings.addEventListener('toggle', () => {
  if (settings.open) settings.scrollIntoView({ block: 'end' });
});
bridge.addEventListener('input', () => { editing = true; });
bridge.addEventListener('submit', async event => {
  event.preventDefault();
  if (saving || !bridge.reportValidity()) return;
  saving = true;
  save.disabled = port.disabled = token.disabled = true;
  const ok = await send({ type: 'UPDATE_CONNECTION_SETTINGS', port: port.valueAsNumber, token: token.value });
  if (ok) {
    editing = false;
    feedback('Connection settings saved.');
  }
  saving = false;
  save.disabled = port.disabled = token.disabled = false;
  await refresh();
});

start.addEventListener('click', async () => {
  start.disabled = true;
  start.textContent = 'Starting…';
  const ok = await send({ type: 'ENSURE_NATIVE_SERVER' });
  start.disabled = false;
  start.textContent = 'Start Server';
  if (ok) feedback('Server start requested.');
  await refresh();
});

void refresh();
window.setInterval(refresh, 2000);
