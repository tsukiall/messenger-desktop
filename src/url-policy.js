'use strict';

// Decides where a URL belongs: inside the Messenger window, in the user's
// default browser, or nowhere. Pure functions only, so it can be unit-tested
// without Electron.

const MESSAGES_URL = 'https://www.facebook.com/messages/';

// Hosts that serve the Facebook web app itself.
const FACEBOOK_HOSTS = new Set(['facebook.com', 'www.facebook.com', 'web.facebook.com']);

// Facebook's outbound-link redirectors (l.php?u=<real url>).
const LINK_SHIM_HOSTS = new Set(['l.facebook.com', 'lm.facebook.com', 'l.messenger.com']);

const MESSENGER_HOSTS = new Set(['messenger.com', 'www.messenger.com']);

// Path prefixes on facebook.com that stay inside the app window.
const APP_PATH_PREFIXES = [
  '/messages', // chats, encrypted chats, PIN / secure storage
  '/messenger_media', // photo and video viewer opened from a chat
  '/groupcall', // voice and video calls (opened as popups)
  '/videocall',
  '/rtc',
  // Signing in, two-factor, account checks and cookie consent:
  '/login',
  '/checkpoint',
  '/two_step_verification',
  '/two_factor',
  '/auth_platform',
  '/recover',
  '/privacy/consent',
  '/cookie',
  '/confirmemail.php',
  '/logout.php',
];

// Paths that mean "Facebook home": after login Facebook sends you here, and
// the app sends you to Messenger instead.
const HOME_PATHS = new Set(['/', '/home.php', '/index.php']);

// Call windows are the only popups allowed to open as their own app window.
const CALL_PATH_PREFIXES = ['/groupcall', '/videocall', '/rtc'];

const EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'tel:']);

// "/login" matches "/login", "/login/...", and "/login.php".
function hasPrefix(pathname, prefixes) {
  const lower = pathname.toLowerCase();
  return prefixes.some((p) => lower === p || lower.startsWith(p + '/') || lower === p + '.php');
}

function parse(url) {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/**
 * Returns the real destination of a Facebook link-shim URL
 * (l.facebook.com/l.php?u=...), or the input unchanged.
 */
function unwrapLinkShim(url) {
  let current = url;
  // Shims can be nested; unwrap a few levels at most.
  for (let i = 0; i < 3; i++) {
    const parsed = parse(current);
    if (!parsed || !LINK_SHIM_HOSTS.has(parsed.hostname.toLowerCase())) return current;
    const target = parsed.searchParams.get('u');
    if (!target || !parse(target)) return current;
    current = target;
  }
  return current;
}

/**
 * Classifies a URL.
 * - { action: 'app' }                  load inside the app window
 * - { action: 'home' }                 Facebook home: go to Messenger instead
 * - { action: 'external', url }        open in the default browser
 * - { action: 'block' }                ignore (unsafe or meaningless)
 */
function classify(url) {
  if (typeof url !== 'string' || url.length === 0) return { action: 'block' };
  if (url === 'about:blank') return { action: 'app' };

  const unwrapped = unwrapLinkShim(url);
  const parsed = parse(unwrapped);
  if (!parsed) return { action: 'block' };

  if (!EXTERNAL_PROTOCOLS.has(parsed.protocol)) return { action: 'block' };
  if (parsed.protocol === 'mailto:' || parsed.protocol === 'tel:') {
    return { action: 'external', url: parsed.href };
  }

  const host = parsed.hostname.toLowerCase();

  if (FACEBOOK_HOSTS.has(host) && parsed.protocol === 'https:') {
    if (HOME_PATHS.has(parsed.pathname)) return { action: 'home' };
    if (hasPrefix(parsed.pathname, APP_PATH_PREFIXES)) return { action: 'app' };
    return { action: 'external', url: parsed.href };
  }

  // messenger.com closed in 2026 and redirects to facebook.com/messages;
  // keep old chat links inside the app so the redirect can happen there.
  if (MESSENGER_HOSTS.has(host) && parsed.protocol === 'https:') {
    return { action: 'app' };
  }

  return { action: 'external', url: parsed.href };
}

function isCallUrl(url) {
  const parsed = parse(url);
  return Boolean(parsed && parsed.protocol === 'https:' &&
    FACEBOOK_HOSTS.has(parsed.hostname.toLowerCase()) &&
    hasPrefix(parsed.pathname, CALL_PATH_PREFIXES));
}

/** True when the URL is a Messenger screen (as opposed to login or other pages). */
function isMessengerPage(url) {
  const parsed = parse(url);
  return Boolean(parsed && parsed.protocol === 'https:' &&
    FACEBOOK_HOSTS.has(parsed.hostname.toLowerCase()) &&
    hasPrefix(parsed.pathname, ['/messages', '/messenger_media']));
}

/**
 * True for https pages on Meta's own domains. Sign-in and security-check flows
 * can pass through pages we don't know about in advance, so before the user
 * reaches Messenger, these are allowed to load inside the app.
 */
function isMetaUrl(url) {
  const parsed = parse(url);
  if (!parsed || parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  return ['facebook.com', 'messenger.com', 'meta.com'].some((d) => host === d || host.endsWith('.' + d));
}

/** True for origins the app trusts with permissions (notifications, mic, camera). */
function isTrustedOrigin(url) {
  const parsed = parse(url);
  if (!parsed || parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  return FACEBOOK_HOSTS.has(host) || MESSENGER_HOSTS.has(host);
}

/** True for Facebook's image CDN, which serves profile pictures for notifications. */
function isFacebookImageUrl(url) {
  const parsed = parse(url);
  if (!parsed || parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  return host === 'fbcdn.net' || host.endsWith('.fbcdn.net') || FACEBOOK_HOSTS.has(host);
}

module.exports = {
  MESSAGES_URL,
  classify,
  unwrapLinkShim,
  isCallUrl,
  isMessengerPage,
  isMetaUrl,
  isTrustedOrigin,
  isFacebookImageUrl,
};
