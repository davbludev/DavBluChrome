import type {
  AgentIdentity,
  BrowserBrand,
  BrowserInfo,
  CursorSettings,
  DropFilePayload,
  ElementTarget,
  Rect,
} from './types.js';

/**
 * All RPC commands executed by the Chrome/Brave Extension on behalf of MCP tools.
 */
export type ExtensionCommandName =
  // Tabs & Navigation
  | 'list_tabs'
  | 'manage_tab'
  | 'navigate'
  | 'wait_for'
  // Vision & Inspection
  | 'snapshot'
  | 'screenshot'
  | 'get_page_content'
  | 'list_frames'
  | 'print_pdf'
  // Interactions (with virtual cursor)
  | 'click'
  | 'hover'
  | 'type_text'
  | 'press_key'
  | 'scroll'
  | 'drag_and_drop'
  | 'form_control'
  | 'handle_dialog'
  // Files
  | 'upload_file'
  | 'download_file'
  | 'downloads'
  // Debugging & Browser Data
  | 'evaluate_js'
  | 'console_logs'
  | 'network_requests'
  | 'cookies'
  | 'web_storage'
  | 'emulate'
  | 'clipboard'
  // Control
  | 'get_status'
  | 'set_paused'
  | 'set_cursor_settings';

export interface ExtensionCommandParamsMap {
  list_tabs: {
    windowId?: number;
  };
  manage_tab: {
    action: 'open' | 'close' | 'activate' | 'reload' | 'duplicate' | 'resize_window' | 'new_window';
    tabId?: number;
    windowId?: number;
    url?: string;
    active?: boolean;
    bypassCache?: boolean;
    width?: number;
    height?: number;
    left?: number;
    top?: number;
    state?: 'normal' | 'minimized' | 'maximized' | 'fullscreen';
  };
  navigate: {
    tabId?: number;
    action?: 'goto' | 'back' | 'forward';
    url?: string;
    waitUntil?: 'none' | 'domcontentloaded' | 'load' | 'networkidle';
    timeoutMs?: number;
  };
  wait_for: {
    tabId?: number;
    selector?: string;
    state?: 'visible' | 'hidden' | 'attached' | 'detached';
    text?: string;
    textGone?: string;
    urlContains?: string;
    networkIdle?: boolean;
    delayMs?: number;
    timeoutMs?: number;
  };
  snapshot: {
    tabId?: number;
    interactiveOnly?: boolean;
    selector?: string;
    maxDepth?: number;
    frameId?: string;
    includeNodes?: boolean;
  };
  screenshot: {
    tabId?: number;
    fullPage?: boolean;
    ref?: string;
    selector?: string;
    format?: 'jpeg' | 'png' | 'webp';
    quality?: number;
    annotate?: boolean;
    showCursor?: boolean;
    maxWidth?: number;
  };
  get_page_content: {
    tabId?: number;
    mode?: 'markdown' | 'text' | 'html' | 'element';
    ref?: string;
    selector?: string;
    frameId?: string;
    maxLength?: number;
  };
  list_frames: {
    tabId?: number;
  };
  print_pdf: {
    tabId?: number;
    landscape?: boolean;
    printBackground?: boolean;
    scale?: number;
    pageRanges?: string;
  };
  click: ElementTarget & {
    tabId?: number;
    button?: 'left' | 'right' | 'middle';
    clickCount?: number;
    modifiers?: Array<'Alt' | 'Control' | 'Meta' | 'Shift'>;
    focusTab?: boolean;
  };
  hover: ElementTarget & {
    tabId?: number;
  };
  type_text: ElementTarget & {
    tabId?: number;
    text: string;
    clear?: boolean;
    submit?: boolean;
    delayMs?: number;
    focusTab?: boolean;
  };
  press_key: {
    tabId?: number;
    key: string;
    modifiers?: Array<'Alt' | 'Control' | 'Meta' | 'Shift'>;
    repeat?: number;
    focusTab?: boolean;
  };
  scroll: ElementTarget & {
    tabId?: number;
    deltaX?: number;
    deltaY?: number;
    to?: 'top' | 'bottom' | 'into_view';
  };
  drag_and_drop: {
    tabId?: number;
    source: ElementTarget;
    target: ElementTarget;
    steps?: number;
  };
  form_control: {
    tabId?: number;
    action: 'select_option' | 'check' | 'uncheck' | 'set_value' | 'fill_form';
    ref?: string;
    selector?: string;
    frameId?: string;
    value?: string;
    label?: string;
    index?: number;
    fields?: Array<{
      ref?: string;
      selector?: string;
      value: string | boolean;
    }>;
  };
  handle_dialog: {
    tabId?: number;
    action: 'status' | 'accept' | 'dismiss' | 'auto';
    promptText?: string;
    autoAction?: 'accept' | 'dismiss' | 'none';
  };
  upload_file: ElementTarget & {
    tabId?: number;
    paths: string[];
    mode?: 'auto' | 'input' | 'chooser' | 'drop';
    dropFiles?: DropFilePayload[];
  };
  download_file: ElementTarget & {
    tabId?: number;
    url?: string;
    filename?: string;
    waitForClick?: boolean;
    sinceTimestamp?: number;
    filenamePattern?: string;
    focusTab?: boolean;
    timeoutMs?: number;
    transferId?: string;
  };
  downloads: {
    action: 'list' | 'cancel';
    downloadId?: number;
    limit?: number;
  };
  evaluate_js: {
    tabId?: number;
    expression: string;
    frameId?: string;
    awaitPromise?: boolean;
  };
  console_logs: {
    tabId?: number;
    level?: 'all' | 'log' | 'info' | 'warn' | 'error' | 'debug' | 'exception';
    search?: string;
    limit?: number;
    clear?: boolean;
  };
  network_requests: {
    tabId?: number;
    action?: 'list' | 'get_body' | 'clear';
    requestId?: string;
    urlContains?: string;
    method?: string;
    minStatus?: number;
    maxStatus?: number;
    onlyFailed?: boolean;
    limit?: number;
  };
  cookies: {
    action: 'get' | 'set' | 'delete' | 'clear';
    tabId?: number;
    url?: string;
    domain?: string;
    name?: string;
    value?: string;
    path?: string;
    secure?: boolean;
    httpOnly?: boolean;
    sameSite?: 'no_restriction' | 'lax' | 'strict' | 'unspecified';
    expirationDate?: number;
  };
  web_storage: {
    tabId?: number;
    storageType: 'local' | 'session';
    action: 'get' | 'get_all' | 'set' | 'remove' | 'clear';
    key?: string;
    value?: string;
  };
  emulate: {
    tabId?: number;
    action?: 'apply' | 'reset';
    width?: number;
    height?: number;
    deviceScaleFactor?: number;
    mobile?: boolean;
    touch?: boolean;
    userAgent?: string;
    colorScheme?: 'light' | 'dark' | 'no-preference';
    timezone?: string;
    latitude?: number;
    longitude?: number;
    accuracy?: number;
    offline?: boolean;
    latencyMs?: number;
    downloadKbps?: number;
    uploadKbps?: number;
  };
  clipboard: {
    tabId?: number;
    action: 'read' | 'write';
    text?: string;
  };
  get_status: Record<string, never>;
  set_paused: {
    paused: boolean;
  };
  set_cursor_settings: Partial<CursorSettings>;
}

// ============================================================================
// Wire Messages: Extension <-> Bridge Hub
// ============================================================================

export type ExtensionToHubMessage =
  | {
      type: 'hello';
      protocolVersion: number;
      browserId: string;
      browserName: BrowserBrand;
      userAgent: string;
      extensionVersion: string;
      paused: boolean;
      token?: string;
    }
  | {
      type: 'pong';
      timestamp: number;
      paused: boolean;
      tabCount?: number;
      activeTabUrl?: string;
      activeTabTitle?: string;
    }
  | {
      type: 'response';
      id: string;
      ok: boolean;
      result?: unknown;
      error?: string;
      code?: string;
    }
  | {
      type: 'state_update';
      paused: boolean;
      tabCount?: number;
      activeTabUrl?: string;
      activeTabTitle?: string;
    };

export type HubToExtensionMessage =
  | {
      type: 'welcome';
      protocolVersion: number;
      serverVersion: string;
      browserId: string;
      uploadToken?: string;
    }
  | {
      type: 'ping';
      timestamp: number;
    }
  | {
      type: 'command';
      id: string;
      command: ExtensionCommandName;
      params: Record<string, unknown>;
      agent: AgentIdentity;
    };

// ============================================================================
// Wire Messages: Stdio MCP Client <-> Bridge Hub
// ============================================================================

export type ClientToHubMessage =
  | {
      type: 'client_hello';
      token: string;
      agentName?: string;
      color?: string;
    }
  | {
      type: 'list_browsers';
      id: string;
    }
  | {
      type: 'invoke';
      id: string;
      browserId?: string;
      command: ExtensionCommandName;
      params: Record<string, unknown>;
      timeoutMs?: number;
    };

export type HubToClientMessage =
  | {
      type: 'client_welcome';
      agent: AgentIdentity;
      browsers: BrowserInfo[];
    }
  | {
      type: 'browsers_result';
      id: string;
      browsers: BrowserInfo[];
    }
  | {
      type: 'invoke_result';
      id: string;
      ok: boolean;
      result?: unknown;
      error?: string;
      code?: string;
    }
  | {
      type: 'error';
      error: string;
    };

// ============================================================================
// Internal Extension Messages: Background <-> Content Script
// ============================================================================

export type ContentMessage =
  | { type: 'PING' }
  | {
      type: 'CURSOR_MOVE';
      fromX: number;
      fromY: number;
      toX: number;
      toY: number;
      durationMs: number;
      agent: AgentIdentity;
      actionLabel?: string;
      targetRect?: Rect;
    }
  | {
      type: 'CURSOR_CLICK';
      x: number;
      y: number;
      button: 'left' | 'right' | 'middle';
      clickCount: number;
      agent: AgentIdentity;
      actionLabel?: string;
      targetRect?: Rect;
    }
  | {
      type: 'CURSOR_TYPE';
      x: number;
      y: number;
      previewText: string;
      masked: boolean;
      agent: AgentIdentity;
      targetRect?: Rect;
    }
  | {
      type: 'CURSOR_SCROLL';
      x: number;
      y: number;
      deltaX: number;
      deltaY: number;
      agent: AgentIdentity;
    }
  | {
      type: 'CURSOR_DRAG';
      fromX: number;
      fromY: number;
      toX: number;
      toY: number;
      durationMs: number;
      agent: AgentIdentity;
      badgeText?: string;
    }
  | {
      type: 'CURSOR_STATUS';
      actionLabel?: string;
      agent?: AgentIdentity;
      paused?: boolean;
      settings?: CursorSettings;
      busy?: boolean;
    }
  | { type: 'CURSOR_HIDE' }
  | {
      type: 'CURSOR_SET_VISIBILITY_TEMP';
      hidden: boolean;
    }
  | { type: 'SCROLL_HOLD'; id: string }
  | { type: 'SCROLL_RELEASE'; id: string }
  | { type: 'CAPTURE_SHIELD'; active: boolean }
  | {
      type: 'SHOW_ANNOTATIONS';
      items: Array<{ ref: string; rect: Rect }>;
    }
  | {
      type: 'CLEAR_ANNOTATIONS';
    }
  | {
      type: 'DOM_INSPECT_SNAPSHOT';
      interactiveOnly?: boolean;
      selector?: string;
      maxDepth?: number;
    }
  | {
      type: 'DOM_RESOLVE_TARGET';
      ref?: string;
      selector?: string;
      text?: string;
      scrollIntoView?: boolean;
    }
  | {
      type: 'DOM_GET_CONTENT';
      mode: 'markdown' | 'text' | 'html' | 'element';
      ref?: string;
      selector?: string;
      maxLength?: number;
    }
  | {
      type: 'DOM_FORM_ACTION';
      action: 'select_option' | 'check' | 'uncheck' | 'set_value';
      ref?: string;
      selector?: string;
      value?: string;
      label?: string;
      index?: number;
    }
  | {
      type: 'DOM_DROP_FILES';
      ref?: string;
      selector?: string;
      x?: number;
      y?: number;
      files: DropFilePayload[];
    }
  | {
      type: 'DOM_WEB_STORAGE';
      storageType: 'local' | 'session';
      action: 'get' | 'get_all' | 'set' | 'remove' | 'clear';
      key?: string;
      value?: string;
    }
  | {
      type: 'DOM_CHECK_WAIT';
      selector?: string;
      state?: 'visible' | 'hidden' | 'attached' | 'detached';
      text?: string;
      textGone?: string;
    }
  | {
      type: 'DOM_IS_PASSWORD_FOCUSED';
    }
  | {
      type: 'DOM_SCROLL_CONTAINER';
      ref?: string;
      selector?: string;
      deltaX?: number;
      deltaY?: number;
      to?: 'top' | 'bottom';
    };
