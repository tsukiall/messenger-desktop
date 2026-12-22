'use strict';

// End-to-end check of the real app against the live Facebook site, without
// signing in. Run with `npm run smoke` (see README). Nothing opens in a
// browser: outside links are recorded instead.

const fs = require('node:fs');
const { BrowserWindow } = require('electron');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function waitForLoad(contents, timeoutMs = 20000) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    contents.once('did-finish-load', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function run({ outputPath, getMainWindow, notifications, setBrowserOpener, quit }) {
  const opened = [];
  setBrowserOpener((url) => {
    opened.push(url);
  });
  // Record notifications instead of showing them, so the test doesn't pop up
  // toasts on the desktop.
  const shown = [];
  notifications.show = async (n) => {
    shown.push({ source: n.source, title: n.title, body: n.body });
  };

  const contents = getMainWindow().webContents;
  const results = {};
  const step = async (name, script, waitMs = 1200) => {
    opened.length = 0;
    shown.length = 0;
    await contents.executeJavaScript(script, true);
    await sleep(waitMs);
    results[name] = { url: contents.getURL(), opened: [...opened], notifications: [...shown] };
  };

  try {
    await waitForLoad(contents);
    await sleep(3000);
    results.initial = {
      url: contents.getURL(),
      title: contents.getTitle(),
      userAgent: contents.getUserAgent(),
      shim: await contents.executeJavaScript(`({
        installed: Boolean(window.__messengerDesktopShim),
        permission: window.Notification && window.Notification.permission,
        pushManagerHidden: !('PushManager' in window),
      })`),
    };
    fs.writeFileSync(outputPath, (await contents.capturePage()).toPNG());

    await step('pageNavigatesToOutsideSite', "location.assign('https://example.com/'); true");

    await step('clickOnLinkShim', `(() => {
      const a = document.createElement('a');
      a.href = 'https://l.facebook.com/l.php?u=' + encodeURIComponent('https://example.org/article?x=1') + '&h=AT0';
      a.textContent = 'link';
      document.body.appendChild(a);
      a.click();
      a.remove();
      return true;
    })()`);

    await step('windowOpenOutsideSite', "window.open('https://github.com/'); true");
    results.windowOpenOutsideSite.windowCount = BrowserWindow.getAllWindows().length;

    await step('pageNotification', `(() => {
      const n = new Notification('Smoke test', { body: 'Hello from the page', tag: 't1' });
      return n instanceof Notification;
    })()`, 600);

    // Before sign-in, an unknown Meta page stays in the app (account flows).
    await step('metaPageBeforeSignIn', "location.assign('https://www.facebook.com/privacy/policy/'); true", 4000);

    // Facebook home should turn into Messenger (here: its sign-in page).
    opened.length = 0;
    await contents.loadURL('https://www.facebook.com/').catch(() => {});
    await sleep(5000);
    results.facebookHome = { url: contents.getURL(), opened: [...opened] };
  } catch (err) {
    results.error = String(err && err.stack || err);
  }

  console.log(JSON.stringify(results, null, 2));
  quit();
}

module.exports = { run };
