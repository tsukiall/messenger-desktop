'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { classify, unwrapLinkShim, isCallUrl, isMessengerPage, isMetaUrl, isTrustedOrigin, isFacebookImageUrl } = require('../src/url-policy');

const action = (url) => classify(url).action;

test('Messenger pages stay in the app', () => {
  assert.equal(action('https://www.facebook.com/messages/'), 'app');
  assert.equal(action('https://www.facebook.com/messages/t/1234567890/'), 'app');
  assert.equal(action('https://www.facebook.com/messages/e2ee/t/1234567890'), 'app');
  assert.equal(action('https://facebook.com/messages'), 'app');
  assert.equal(action('https://www.facebook.com/messenger_media/?attachment_id=1&thread_id=2'), 'app');
});

test('sign-in and account-check pages stay in the app', () => {
  for (const url of [
    'https://www.facebook.com/login/',
    'https://www.facebook.com/login.php?next=x',
    'https://www.facebook.com/login/device-based/regular/login/',
    'https://www.facebook.com/checkpoint/?next',
    'https://www.facebook.com/two_step_verification/two_factor/',
    'https://www.facebook.com/auth_platform/codesubmit/',
    'https://www.facebook.com/privacy/consent/user_cookie_choice/',
  ]) {
    assert.equal(action(url), 'app', url);
  }
});

test('Facebook home redirects to Messenger', () => {
  assert.equal(action('https://www.facebook.com/'), 'home');
  assert.equal(action('https://www.facebook.com/home.php'), 'home');
  assert.equal(action('https://www.facebook.com/?sk=h_chr'), 'home');
});

test('the rest of Facebook opens in the browser', () => {
  for (const url of [
    'https://www.facebook.com/zuck',
    'https://www.facebook.com/profile.php?id=4',
    'https://www.facebook.com/watch/?v=1',
    'https://www.facebook.com/groups/123',
    'https://www.facebook.com/marketplace/item/1',
    'https://www.facebook.com/messagesfoo', // not actually /messages
    'https://www.facebook.com/loginx',
  ]) {
    const result = classify(url);
    assert.equal(result.action, 'external', url);
    assert.equal(result.url, url);
  }
});

test('plain http Facebook URLs are not trusted as in-app pages', () => {
  assert.equal(action('http://www.facebook.com/messages/'), 'external');
});

test('lookalike hosts open in the browser, not the app', () => {
  assert.equal(action('https://facebook.com.evil.example/messages/'), 'external');
  assert.equal(action('https://evilfacebook.com/messages/'), 'external');
});

test('outside links open in the browser, with Facebook link-shim removed', () => {
  const target = 'https://example.com/article?a=1&b=2';
  const shim = `https://l.facebook.com/l.php?u=${encodeURIComponent(target)}&h=AT0abc`;
  assert.deepEqual(classify(shim), { action: 'external', url: target });
  assert.deepEqual(classify('https://github.com/'), { action: 'external', url: 'https://github.com/' });
});

test('link shim pointing at a chat stays in the app', () => {
  const shim = `https://l.facebook.com/l.php?u=${encodeURIComponent('https://www.facebook.com/messages/t/1/')}`;
  assert.equal(action(shim), 'app');
});

test('nested and malformed link shims', () => {
  const inner = `https://l.facebook.com/l.php?u=${encodeURIComponent('https://example.org/')}`;
  const outer = `https://lm.facebook.com/l.php?u=${encodeURIComponent(inner)}`;
  assert.equal(unwrapLinkShim(outer), 'https://example.org/');
  assert.equal(unwrapLinkShim('https://l.facebook.com/l.php'), 'https://l.facebook.com/l.php');
  assert.equal(unwrapLinkShim('https://l.facebook.com/l.php?u=not%20a%20url'), 'https://l.facebook.com/l.php?u=not%20a%20url');
});

test('mailto and tel go to the system handler', () => {
  assert.deepEqual(classify('mailto:someone@example.com'), { action: 'external', url: 'mailto:someone@example.com' });
  assert.equal(action('tel:+15555550100'), 'external');
});

test('dangerous or unknown schemes are blocked', () => {
  for (const url of ['javascript:alert(1)', 'file:///C:/Windows/System32/calc.exe', 'ms-settings:', 'data:text/html,hi', '', 'not a url']) {
    assert.equal(action(url), 'block', url);
  }
  assert.equal(action(undefined), 'block');
});

test('old messenger.com links stay in the app so they can redirect', () => {
  assert.equal(action('https://www.messenger.com/t/123'), 'app');
});

test('about:blank popups are allowed (calls may start this way)', () => {
  assert.equal(action('about:blank'), 'app');
});

test('call detection', () => {
  assert.equal(isCallUrl('https://www.facebook.com/groupcall/ROOM:123/?call_id=1'), true);
  assert.equal(isCallUrl('https://www.facebook.com/videocall/incall/?peer_id=1'), true);
  assert.equal(isCallUrl('https://www.facebook.com/messages/t/1'), false);
  assert.equal(isCallUrl('https://evil.example/groupcall/'), false);
});

test('trusted origins for permissions', () => {
  assert.equal(isTrustedOrigin('https://www.facebook.com'), true);
  assert.equal(isTrustedOrigin('https://www.facebook.com/messages/t/1'), true);
  assert.equal(isTrustedOrigin('http://www.facebook.com'), false);
  assert.equal(isTrustedOrigin('https://example.com'), false);
  assert.equal(isTrustedOrigin(''), false);
});

test('notification icons only load from Facebook image hosts', () => {
  assert.equal(isFacebookImageUrl('https://scontent.xx.fbcdn.net/v/t1/abc.jpg'), true);
  assert.equal(isFacebookImageUrl('https://example.com/a.png'), false);
  assert.equal(isFacebookImageUrl('https://notfbcdn.net/a.png'), false);
  assert.equal(isFacebookImageUrl('http://scontent.xx.fbcdn.net/a.png'), false);
});

test('Messenger page detection', () => {
  assert.equal(isMessengerPage('https://www.facebook.com/messages/t/1/'), true);
  assert.equal(isMessengerPage('https://www.facebook.com/messenger_media/?attachment_id=1'), true);
  assert.equal(isMessengerPage('https://www.facebook.com/login/'), false);
  assert.equal(isMessengerPage('https://www.facebook.com/checkpoint/'), false);
  assert.equal(isMessengerPage('file:///C:/app/offline.html'), false);
});

test('Meta domain detection for sign-in flows', () => {
  assert.equal(isMetaUrl('https://www.facebook.com/some/new/checkpoint'), true);
  assert.equal(isMetaUrl('https://accountscenter.facebook.com/'), true);
  assert.equal(isMetaUrl('https://auth.meta.com/'), true);
  assert.equal(isMetaUrl('https://www.messenger.com/'), true);
  assert.equal(isMetaUrl('https://facebook.com.evil.example/'), false);
  assert.equal(isMetaUrl('https://notfacebook.com/'), false);
  assert.equal(isMetaUrl('http://www.facebook.com/'), false);
});
