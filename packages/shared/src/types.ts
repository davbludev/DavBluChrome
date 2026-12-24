export type BrowserBrand = 'Chrome' | 'Brave' | 'Edge' | 'Chromium' | 'Unknown';

export interface BrowserInfo {
  browserId: string;
  browserName: BrowserBrand;
  userAgent: string;
  extensionVersion: string;
  connectedAt: number;
  lastSeenAt: number;
  paused: boolean;
  tabCount?: number;
  activeTabUrl?: string;
  activeTabTitle?: string;
}

export interface AgentIdentity {
  agentId: string;
  agentName: string;
  color: string;
}

export interface TabInfo {
  tabId: number;
  windowId: number;
  index: number;
  title: string;
  url: string;
  active: boolean;
  pinned: boolean;
  audible: boolean;
  muted: boolean;
  status?: string;
  incognito: boolean;
  groupId: number;
  debuggerAttached: boolean;
}

export interface WindowInfo {
  windowId: number;
  focused: boolean;
  state?: string;
  left?: number;
  top?: number;
  width?: number;
  height?: number;
  incognito: boolean;
  tabCount: number;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FrameInfo {
  frameId: string;
  parentFrameId?: string;
  name?: string;
  url: string;
  securityOrigin?: string;
}

export interface SnapshotNode {
  ref?: string;
  role: string;
  name: string;
  value?: string;
  description?: string;
  tagName?: string;
  inputType?: string;
  href?: string;
  placeholder?: string;
  checked?: boolean | 'mixed';
  disabled?: boolean;
  expanded?: boolean;
  selected?: boolean;
  required?: boolean;
  readonly?: boolean;
  focused?: boolean;
  interactive: boolean;
  rect?: Rect;
  frameId?: string;
  children?: SnapshotNode[];
}

export interface SnapshotResult {
  tabId: number;
  url: string;
  title: string;
  viewport: { width: number; height: number; scrollX: number; scrollY: number };
  totalRefs: number;
  treeText: string;
  nodes?: SnapshotNode[];
}

export interface ScreenshotResult {
  tabId: number;
  format: 'jpeg' | 'png' | 'webp';
  mimeType: string;
  dataBase64: string;
  width?: number;
  height?: number;
  savedPath?: string;
  annotatedCount?: number;
}

export interface ElementTarget {
  ref?: string;
  selector?: string;
  text?: string;
  x?: number;
  y?: number;
  frameId?: string;
}

export interface DownloadInfo {
  id: number;
  url: string;
  finalUrl?: string;
  filename: string;
  mime?: string;
  state: 'in_progress' | 'interrupted' | 'complete';
  error?: string;
  fileSize: number;
  bytesReceived: number;
  startTime: string;
  endTime?: string;
  savedPath?: string;
  captureId?: string;
  capturedSilently?: boolean;
}

export interface ConsoleEntry {
  id: number;
  timestamp: number;
  level: 'log' | 'info' | 'warn' | 'error' | 'debug' | 'exception';
  text: string;
  url?: string;
  lineNumber?: number;
  columnNumber?: number;
  stackTrace?: string;
}

export interface NetworkEntry {
  requestId: string;
  timestamp: number;
  url: string;
  method: string;
  resourceType?: string;
  status?: number;
  statusText?: string;
  mimeType?: string;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  postData?: string;
  encodedDataLength?: number;
  durationMs?: number;
  failed?: boolean;
  errorText?: string;
  finished: boolean;
}

export interface DialogInfo {
  open: boolean;
  type?: 'alert' | 'confirm' | 'prompt' | 'beforeunload';
  message?: string;
  defaultPrompt?: string;
  url?: string;
  openedAt?: number;
}

export interface CookieInfo {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  sameSite?: string;
  expirationDate?: number;
  session?: boolean;
}

export interface ActionLogEntry {
  id: string;
  timestamp: number;
  agentName: string;
  agentColor: string;
  command: string;
  summary: string;
  tabId?: number;
  status: 'running' | 'ok' | 'error';
  error?: string;
}

export interface CursorSettings {
  visible: boolean;
  showHud: boolean;
  showEdgeGlow?: boolean;
  showTabTitle?: boolean;
  animationSpeed: number; // multiplier, 1.0 = normal
  idleTimeoutMs?: number; // ms before auto-hiding cursor, HUD, and active-tab indicators after inactivity; 0 disables auto-hide
}

export interface DropFilePayload {
  name: string;
  mimeType: string;
  base64: string;
}

export interface BridgeConfig {
  port: number;
  token: string;
  requireExtensionToken: boolean;
}
