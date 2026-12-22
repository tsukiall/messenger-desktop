'use strict';

const path = require('node:path');
const {
  app, BrowserWindow, Menu, Notification, Tray, clipboard, desktopCapturer, dialog,
  ipcMain, nativeImage, nativeTheme, net, screen, session, shell,
} = require('electron');
const policy = require('./url-policy');
const { Settings } = require('./settings');
const { NotificationCenter, sanitizePayload } = require('./notifications');
const { UnreadTracker } = require('./unread');

const APP_ID = 'local.messenger-desktop'; // keep in sync with build.appId in package.json
const APP_NAME = 'Messenger Desktop';
const PARTITION = 'persist:messenger';
const ASSETS = path.join(__dirname, '..', 'assets');
const PRELOAD = path.join(__dirname, 'preload.js');
const START_HIDDEN_FLAG = '--hidden';
const FACEBOOK_HOME = 'https://www.facebook.com/';

const ALLOWED_PERMISSIONS = new Set([
  'notifications',
  'media', // microphone and camera for calls
  'display-capture', // screen sharing in calls
  'speaker-selection',
  'fullscreen',
  'clipboard-read',
  'clipboard-sanitized-write',
]);

// Hides Facebook's global top bar on Messenger pages and gives its height
// back to the chat. Facebook sets --header-height on the root and again at
// theme boundaries, so override it in all of those places.
const HIDE_HEADER_CSS = `
  div[role="banner"] { display: none !important; }
  :root, .__fb-light-mode, .__fb-dark-mode { --header-height: 0px !important; }
`;

// Development-only hooks used by the smoke test (see README).
const SMOKE_TEST_OUTPUT = app.isPackaged ? undefined : process.env.MD_SMOKE_TEST;
if (!app.isPackaged && process.env.MD_USER_DATA) app.setPath('userData', process.env.MD_USER_DATA);

// Messenger sounds should play without a click first, like the old app.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// Chromium otherwise slows timers in hidden pages to once a minute after five
// minutes, which delays messages and notifications while the app is in the tray.
app.commandLine.appendSwitch('disable-features', 'IntensiveWakeUpThrottling');

if (process.platform === 'win32') app.setAppUserModelId(APP_ID);

let settings;
let ses;
let mainWindow = null;
let pendingMaximize = false;
let tray = null;
let isQuitting = false;
let notifications;
let unread;
let retryTimer = null;
let openInBrowser = (url) => shell.openExternal(url);
const appContentsIds = new Set();
const headerCssKeys = new Map(); // webContents id -> key returned by insertCSS
const lastMessengerUrl = new Map(); // webContents id -> last Messenger URL shown

const assetPath = (...parts) => path.join(ASSETS, ...parts);
const appIcon = () => nativeImage.createFromPath(assetPath('icon.png'));

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showMainWindow());
  app.on('before-quit', () => {
    isQuitting = true;
    settings?.saveNow();
  });
  app.on('window-all-closed', () => app.quit());
  app.whenReady().then(start);
}

function start() {
  settings = new Settings(app.getPath('userData'));
  ses = session.fromPartition(PARTITION);
  configureSession(ses);
  registerIpc();

  notifications = new NotificationCenter({
    session: ses,
    appName: APP_NAME,
    appIcon: appIcon(),
    showPreview: () => settings.get('showMessagePreview'),
    onClick: onNotificationClick,
  });

  unread = new UnreadTracker({
    getContents: () => mainWindow?.webContents ?? null,
    isWindowFocused: () => Boolean(mainWindow && mainWindow.isVisible() && mainWindow.isFocused()),
    lastNotificationAt: () => notifications.lastShownAt,
    onCountChange: updateUnreadIndicators,
    onMissedNotification: (chat, count) => {
      notifications.show({
        id: `fallback-${Date.now()}`,
        source: 'fallback',
        title: chat ? chat.name : APP_NAME,
        body: chat ? chat.preview : `You have ${count} unread ${count === 1 ? 'chat' : 'chats'}`,
        icon: '',
        tag: 'fallback',
        silent: false,
        url: chat ? chat.href : '',
        contents: null,
      });
      flashIfUnfocused();
    },
  });

  refreshMenus();
  if (!SMOKE_TEST_OUTPUT) createTray();
  const startHidden = process.argv.includes(START_HIDDEN_FLAG) || Boolean(SMOKE_TEST_OUTPUT);
  createMainWindow({ show: !startHidden });
  if (SMOKE_TEST_OUTPUT) {
    require('../test/smoke').run({
      outputPath: SMOKE_TEST_OUTPUT,
      getMainWindow: () => mainWindow,
      notifications,
      setBrowserOpener: (fn) => { openInBrowser = fn; },
      quit: () => { isQuitting = true; app.exit(0); },
    });
  }
}

// --- Session: identity, permissions, screen sharing --------------------------

function chromeUserAgent() {
  const major = process.versions.chrome.split('.')[0];
  const platform = {
    win32: 'Windows NT 10.0; Win64; x64',
    darwin: 'Macintosh; Intel Mac OS X 10_15_7',
  }[process.platform] ?? 'X11; Linux x86_64';
  // Facebook serves a degraded page to user agents it doesn't recognise, so
  // present as the Chrome version Electron is built on.
  return `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

function configureSession(s) {
  const userAgent = chromeUserAgent();
  app.userAgentFallback = userAgent;
  s.setUserAgent(userAgent);

  s.setPermissionRequestHandler((contents, permission, callback, details) => {
    const origin = details.requestingUrl || contents.getURL();
    callback(ALLOWED_PERMISSIONS.has(permission) && policy.isTrustedOrigin(origin));
  });
  s.setPermissionCheckHandler((_contents, permission, requestingOrigin) =>
    ALLOWED_PERMISSIONS.has(permission) && policy.isTrustedOrigin(requestingOrigin));

  s.setDisplayMediaRequestHandler((request, callback) => {
    pickScreenToShare(request).then(callback, () => callback(null));
  });
}

async function pickScreenToShare(request) {
  if (!policy.isTrustedOrigin(request.securityOrigin)) return null;
  const sources = await desktopCapturer.getSources({
    types: ['screen', 'window'],
    thumbnailSize: { width: 0, height: 0 },
  });
  const choices = sources.slice(0, 12);
  if (choices.length === 0) return null;
  const parent = BrowserWindow.getFocusedWindow() ?? mainWindow;
  const labels = choices.map((s) => (s.id.startsWith('screen:') ? `Entire screen: ${s.name}` : s.name));
  const { response } = await dialog.showMessageBox(parent, {
    type: 'question',
    title: 'Share your screen',
    message: 'What do you want to share?',
    buttons: [...labels, 'Cancel'],
    cancelId: labels.length,
  });
  if (response >= choices.length) return null;
  const streams = { video: choices[response] };
  if (request.audioRequested && process.platform === 'win32') streams.audio = 'loopback';
  return streams;
}

// --- IPC from the preload ----------------------------------------------------

function isAppSender(event) {
  return appContentsIds.has(event.sender.id);
}

function registerIpc() {
  ipcMain.on('md:classify-url', (event, url) => {
    try {
      event.returnValue = decide(event.sender, String(url));
    } catch {
      event.returnValue = { action: 'block' };
    }
  });

  ipcMain.on('md:open-external', (event, url) => {
    if (isAppSender(event)) openExternal(String(url));
  });

  ipcMain.on('md:notify', (event, raw) => {
    if (!isAppSender(event) || !policy.isTrustedOrigin(event.senderFrame?.url ?? '')) return;
    const payload = sanitizePayload(raw);
    if (!payload) return;
    notifications.show({ ...payload, contents: event.sender });
    flashIfUnfocused();
  });

  ipcMain.on('md:notification-close', (event, id) => {
    if (isAppSender(event)) notifications.close(event.sender, String(id));
  });
}

function onNotificationClick(n) {
  showMainWindow();
  if (n.source === 'page') {
    // Facebook's own click handler opens the right chat.
    notifications.tellPage(n, 'click');
  } else if (n.url && policy.classify(n.url).action === 'app' && mainWindow) {
    mainWindow.webContents.send('md:open-thread', n.url);
  }
}

// --- Main window -------------------------------------------------------------

function windowWebPreferences() {
  return {
    partition: PARTITION,
    preload: PRELOAD,
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    spellcheck: true,
  };
}

function initialBounds() {
  const fallback = { width: 1100, height: 760 };
  const saved = settings.get('windowBounds');
  if (!saved || typeof saved !== 'object') return fallback;
  const { x, y, width, height } = saved;
  if (![x, y, width, height].every(Number.isFinite)) return fallback;
  const onScreen = screen.getAllDisplays().some(({ workArea: a }) =>
    x < a.x + a.width && x + width > a.x && y < a.y + a.height && y + height > a.y);
  return onScreen ? { x, y, width, height } : { width, height };
}

function createMainWindow({ show }) {
  const win = new BrowserWindow({
    ...initialBounds(),
    minWidth: 480,
    minHeight: 400,
    show: false,
    title: APP_NAME,
    icon: assetPath('icon.png'),
    autoHideMenuBar: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#18191a' : '#ffffff',
    webPreferences: windowWebPreferences(),
  });
  mainWindow = win;
  pendingMaximize = Boolean(settings.get('windowMaximized'));
  wireContents(win.webContents);
  trackBounds(win);

  win.once('ready-to-show', () => {
    if (show) showMainWindow();
  });

  win.on('close', (event) => {
    if (isQuitting || !settings.get('closeToTray') || !tray) return;
    event.preventDefault();
    win.hide();
    showTrayHintOnce();
  });
  win.on('closed', () => {
    mainWindow = null;
    if (!isQuitting) app.quit();
  });
  win.on('focus', () => win.flashFrame(false));
  win.on('page-title-updated', (event, title) => {
    event.preventDefault();
    unread.handleTitle(title);
  });

  const contents = win.webContents;
  contents.on('did-finish-load', () => {
    if (policy.isTrustedOrigin(contents.getURL())) {
      stopRetrying();
      unread.pageLoaded();
    }
  });
  contents.on('did-fail-load', (_event, errorCode, errorDescription, _url, isMainFrame) => {
    if (isMainFrame && isNetworkError(errorCode)) showOfflinePage(errorDescription);
  });
  contents.on('render-process-gone', (_event, details) => {
    if (details.reason !== 'clean-exit') setTimeout(() => contents.reload(), 1000);
  });

  win.loadURL(policy.MESSAGES_URL);
  return win;
}

function showMainWindow() {
  if (!mainWindow) {
    createMainWindow({ show: true });
    return;
  }
  if (pendingMaximize) {
    pendingMaximize = false;
    mainWindow.maximize();
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function flashIfUnfocused() {
  if (mainWindow && !mainWindow.isFocused()) mainWindow.flashFrame(true);
}

function trackBounds(win) {
  const save = () => {
    if (win.isDestroyed()) return;
    settings.set('windowMaximized', win.isMaximized());
    if (!win.isMaximized() && !win.isMinimized() && !win.isFullScreen()) {
      settings.set('windowBounds', win.getBounds());
    }
  };
  for (const event of ['resize', 'move', 'maximize', 'unmaximize']) win.on(event, save);
}

// --- Navigation policy, applied to every app window --------------------------

function wireContents(contents) {
  const id = contents.id;
  appContentsIds.add(id);
  contents.once('destroyed', () => {
    appContentsIds.delete(id);
    headerCssKeys.delete(id);
    lastMessengerUrl.delete(id);
  });

  contents.setWindowOpenHandler(({ url }) => handleWindowOpen(url));
  contents.on('did-create-window', (child) => wireContents(child.webContents));

  contents.on('will-navigate', (event) => {
    if (!allowNavigation(contents, event.url)) event.preventDefault();
  });
  contents.on('will-redirect', (event) => {
    // Server redirects are part of sign-in and security flows; let Meta's
    // domains through and send anything else to the browser.
    if (!event.isMainFrame) return;
    const decision = policy.classify(event.url);
    if (decision.action === 'app' || decision.action === 'home' || policy.isMetaUrl(event.url)) return;
    event.preventDefault();
    if (decision.action === 'external') openExternal(decision.url);
  });
  contents.on('did-navigate', (_event, url) => {
    if (policy.classify(url).action === 'home') contents.loadURL(policy.MESSAGES_URL);
    rememberMessengerUrl(contents, url);
  });
  contents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
    if (isMainFrame) handleInPageNavigation(contents, url);
  });

  contents.on('dom-ready', () => {
    headerCssKeys.delete(id); // a new document has none of our CSS yet
    applyHeaderCss(contents);
    contents.setZoomLevel(settings.get('zoomLevel'));
  });
  contents.on('zoom-changed', (_event, direction) => changeZoom(direction === 'in' ? 0.5 : -0.5));
  contents.on('context-menu', (_event, params) => showContextMenu(contents, params));
  contents.on('will-attach-webview', (event) => event.preventDefault());
}

function rememberMessengerUrl(contents, url) {
  if (policy.isMessengerPage(url)) lastMessengerUrl.set(contents.id, url);
}

/**
 * The URL policy, plus one exception: until the user reaches Messenger
 * (signing in, security checks, cookie consent), Meta's own pages load in the
 * app so those flows can finish even when they use pages we don't know about.
 */
function decide(contents, url) {
  const decision = policy.classify(url);
  if (decision.action === 'external' && policy.isMetaUrl(decision.url) &&
      !policy.isMessengerPage(contents.getURL())) {
    return { action: 'app' };
  }
  return decision;
}

function allowNavigation(contents, url) {
  const decision = decide(contents, url);
  if (decision.action === 'app') return true;
  if (decision.action === 'home') {
    setImmediate(() => contents.loadURL(policy.MESSAGES_URL));
    return false;
  }
  if (decision.action === 'external') openExternal(decision.url);
  return false;
}

function handleInPageNavigation(contents, url) {
  const decision = policy.classify(url);
  if (decision.action === 'app') {
    rememberMessengerUrl(contents, url);
    applyHeaderCss(contents);
    return;
  }
  // Facebook's router switched to a non-Messenger page without a full
  // navigation (for example a profile). Open it in the browser and go back.
  const previous = lastMessengerUrl.get(contents.id);
  if (!previous) return; // not in Messenger yet: leave account flows alone
  if (decision.action === 'external') openExternal(decision.url);
  if (contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
  else contents.loadURL(previous);
}

function handleWindowOpen(url) {
  const decision = policy.classify(url);
  if (decision.action === 'app' && (url === 'about:blank' || policy.isCallUrl(url))) {
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        width: 1000,
        height: 720,
        autoHideMenuBar: true,
        icon: assetPath('icon.png'),
        backgroundColor: '#000000',
        webPreferences: windowWebPreferences(),
      },
    };
  }
  if (decision.action === 'app' && mainWindow) {
    mainWindow.loadURL(url);
    showMainWindow();
  } else if (decision.action === 'external') {
    openExternal(decision.url);
  } else if (decision.action === 'home') {
    openExternal(FACEBOOK_HOME);
  }
  return { action: 'deny' };
}

/** Opens a URL in the default browser (or mail app), never anything unsafe. */
function openExternal(url) {
  const decision = policy.classify(url);
  let target = null;
  if (decision.action === 'external') target = decision.url;
  else if (decision.action === 'home') target = FACEBOOK_HOME;
  else if (decision.action === 'app' && url !== 'about:blank') target = policy.unwrapLinkShim(url);
  if (!target) return;
  Promise.resolve(openInBrowser(target)).catch((err) => console.error('Could not open link:', err));
}

// --- Facebook top bar ---------------------------------------------------------

async function applyHeaderCss(contents) {
  if (contents.isDestroyed()) return;
  const id = contents.id;
  const key = headerCssKeys.get(id);
  const wanted = settings.get('hideFacebookHeader') && policy.isMessengerPage(contents.getURL());
  try {
    if (wanted && !key) {
      headerCssKeys.set(id, 'pending');
      headerCssKeys.set(id, await contents.insertCSS(HIDE_HEADER_CSS));
    } else if (!wanted && key && key !== 'pending') {
      headerCssKeys.delete(id);
      await contents.removeInsertedCSS(key);
    }
  } catch {
    headerCssKeys.delete(id);
  }
}

// --- Zoom ----------------------------------------------------------------------

function setZoom(level) {
  const clamped = Math.max(-3, Math.min(5, level));
  settings.set('zoomLevel', clamped);
  mainWindow?.webContents.setZoomLevel(clamped);
}

function changeZoom(delta) {
  setZoom(settings.get('zoomLevel') + delta);
}

// --- Offline -------------------------------------------------------------------

function isNetworkError(code) {
  // Chromium net errors: -7 timed out, -21 network changed, -100..-199 connection errors.
  return code === -7 || code === -21 || (code <= -100 && code > -200);
}

function showOfflinePage(reason) {
  if (!mainWindow) return;
  mainWindow.loadFile(assetPath('offline.html'), { query: { reason: String(reason || '') } });
  stopRetrying();
  retryTimer = setInterval(() => {
    if (net.isOnline() && mainWindow) {
      stopRetrying();
      mainWindow.loadURL(policy.MESSAGES_URL);
    }
  }, 10000);
}

function stopRetrying() {
  clearInterval(retryTimer);
  retryTimer = null;
}

// --- Unread count: taskbar badge and tray ----------------------------------------

function badgeImage(count) {
  const name = count > 9 ? 'badge-9plus.png' : `badge-${count}.png`;
  return nativeImage.createFromPath(assetPath('badges', name));
}

function updateUnreadIndicators(count) {
  const label = count > 0 ? `${APP_NAME} (${count})` : APP_NAME;
  if (mainWindow) {
    mainWindow.setTitle(label);
    if (process.platform === 'win32') {
      mainWindow.setOverlayIcon(count > 0 ? badgeImage(count) : null, count > 0 ? `${count} unread` : '');
    }
  }
  if (process.platform !== 'win32') app.setBadgeCount(count);
  if (tray) {
    tray.setImage(nativeImage.createFromPath(assetPath(count > 0 ? 'tray-unread.png' : 'tray.png')));
    tray.setToolTip(count > 0 ? `${APP_NAME} — ${count} unread` : APP_NAME);
  }
}

// --- Tray and menus --------------------------------------------------------------

function createTray() {
  try {
    tray = new Tray(nativeImage.createFromPath(assetPath('tray.png')));
  } catch (err) {
    console.error('Tray unavailable; closing the window will quit:', err);
    tray = null;
    return;
  }
  tray.setToolTip(APP_NAME);
  tray.on('click', () => showMainWindow());
  refreshMenus();
}

function showTrayHintOnce() {
  if (settings.get('trayHintShown') || !Notification.isSupported()) return;
  settings.set('trayHintShown', true);
  new Notification({
    title: APP_NAME,
    body: 'Still running in the tray so you get messages. Right-click the tray icon to quit.',
    icon: appIcon(),
  }).show();
}

const loginItemSupported = () => process.platform === 'win32' || process.platform === 'darwin';

function isStartAtLogin() {
  return app.getLoginItemSettings({ args: [START_HIDDEN_FLAG] }).openAtLogin;
}

function setStartAtLogin(enabled) {
  app.setLoginItemSettings({ openAtLogin: enabled, args: [START_HIDDEN_FLAG] });
  refreshMenus();
}

function setSetting(key, value) {
  settings.set(key, value);
  refreshMenus();
}

function settingItems() {
  const items = [
    {
      label: 'Show message text in notifications',
      type: 'checkbox',
      checked: settings.get('showMessagePreview'),
      click: (item) => setSetting('showMessagePreview', item.checked),
    },
    {
      label: 'Close to tray',
      type: 'checkbox',
      checked: settings.get('closeToTray'),
      click: (item) => setSetting('closeToTray', item.checked),
    },
  ];
  if (loginItemSupported()) {
    items.push({
      label: 'Start when I sign in to Windows',
      type: 'checkbox',
      checked: app.isPackaged && isStartAtLogin(),
      enabled: app.isPackaged, // a dev build would register electron.exe
      click: (item) => setStartAtLogin(item.checked),
    });
  }
  return items;
}

function refreshMenus() {
  Menu.setApplicationMenu(Menu.buildFromTemplate(appMenuTemplate()));
  tray?.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Messenger', click: () => showMainWindow() },
    { type: 'separator' },
    ...settingItems(),
    { type: 'separator' },
    { label: 'Quit', click: () => quitApp() },
  ]));
}

function appMenuTemplate() {
  return [
    {
      label: '&File',
      submenu: [
        ...settingItems(),
        {
          label: 'Hide Facebook top bar',
          type: 'checkbox',
          checked: settings.get('hideFacebookHeader'),
          click: (item) => {
            setSetting('hideFacebookHeader', item.checked);
            if (mainWindow) applyHeaderCss(mainWindow.webContents);
          },
        },
        { type: 'separator' },
        {
          label: 'Go to Messenger',
          accelerator: 'CmdOrCtrl+Shift+M',
          click: () => {
            showMainWindow();
            mainWindow?.loadURL(policy.MESSAGES_URL);
          },
        },
        { label: 'Open Facebook in browser', click: () => openExternal(FACEBOOK_HOME) },
        { label: 'Log out…', click: () => logOut() },
        { type: 'separator' },
        { label: 'Quit', accelerator: 'CmdOrCtrl+Q', click: () => quitApp() },
      ],
    },
    { role: 'editMenu' },
    {
      label: '&View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { type: 'separator' },
        { label: 'Zoom in', accelerator: 'CmdOrCtrl+=', click: () => changeZoom(0.5) },
        { label: 'Zoom out', accelerator: 'CmdOrCtrl+-', click: () => changeZoom(-0.5) },
        { label: 'Actual size', accelerator: 'CmdOrCtrl+0', click: () => setZoom(0) },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        { role: 'toggleDevTools' },
      ],
    },
    { role: 'windowMenu' },
  ];
}

function quitApp() {
  isQuitting = true;
  app.quit();
}

async function logOut() {
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'question',
    buttons: ['Log out', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    title: APP_NAME,
    message: 'Log out of Messenger in this app?',
    detail: 'This clears everything this app has saved. Your browsers stay signed in. ' +
      'To see your encrypted chats again after you log back in, you\'ll need your Messenger PIN.',
  });
  if (response !== 0) return;
  await ses.clearStorageData();
  await ses.clearCache();
  unread.reset();
  mainWindow?.loadURL(policy.MESSAGES_URL);
}

// --- Context menu -----------------------------------------------------------------

function showContextMenu(contents, params) {
  const items = [];
  const separator = { type: 'separator' };

  if (params.misspelledWord) {
    for (const suggestion of params.dictionarySuggestions.slice(0, 5)) {
      items.push({ label: suggestion, click: () => contents.replaceMisspelling(suggestion) });
    }
    if (params.dictionarySuggestions.length === 0) items.push({ label: 'No suggestions', enabled: false });
    items.push({
      label: 'Add to dictionary',
      click: () => contents.session.addWordToSpellCheckerDictionary(params.misspelledWord),
    });
    items.push(separator);
  }

  if (params.linkURL) {
    const decision = policy.classify(params.linkURL);
    if (decision.action !== 'block') {
      const target = decision.url ?? policy.unwrapLinkShim(params.linkURL);
      items.push(
        { label: 'Open link in browser', click: () => openExternal(target) },
        { label: 'Copy link address', click: () => clipboard.writeText(target) },
        separator,
      );
    }
  }

  if (params.mediaType === 'image' && params.srcURL) {
    items.push(
      { label: 'Copy image', click: () => contents.copyImageAt(params.x, params.y) },
      { label: 'Save image as…', click: () => contents.downloadURL(params.srcURL) },
      separator,
    );
  }

  const flags = params.editFlags;
  if (params.isEditable) {
    items.push(
      { role: 'undo', enabled: flags.canUndo },
      { role: 'redo', enabled: flags.canRedo },
      separator,
      { role: 'cut', enabled: flags.canCut },
      { role: 'copy', enabled: flags.canCopy },
      { role: 'paste', enabled: flags.canPaste },
      { role: 'selectAll', enabled: flags.canSelectAll },
    );
  } else if (params.selectionText.trim()) {
    items.push({ role: 'copy' });
  }

  if (!app.isPackaged) {
    items.push(separator, { label: 'Inspect element', click: () => contents.inspectElement(params.x, params.y) });
  }

  const tidy = items.filter((item, i, all) =>
    item.type !== 'separator' || (i > 0 && i < all.length - 1 && all[i - 1].type !== 'separator'));
  if (tidy.length > 0) {
    Menu.buildFromTemplate(tidy).popup({ window: BrowserWindow.fromWebContents(contents) ?? undefined });
  }
}
