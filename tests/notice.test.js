'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { chromium } = require('playwright-core');

const { findChrome } = require('../lib/config');
const { PANEL_URL } = require('../lib/dounai-account');
const { dismissDounaiNotice } = require('../lib/dounai-notice');
const { waitForLogin } = require('../app');
const { runDounaiSignin, readDounaiState } = require('../sites/dounai');
const { captureSuccessEvidence } = require('../lib/dounai-diagnostics');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const TASK_DIR = process.env.DOUNAI_NOTICE_TEST_TASK_DIR ||
  path.join(PROJECT_ROOT, 'temp/notice-win-20261201');
const TEST_ACCOUNT = (process.env.DOUNAI_TEST_ACCOUNT || 'friend-test').trim();
const CHROME_EXECUTABLE = process.env.DOUNAI_TEST_CHROME_PATH ||
  (process.platform === 'win32'
    ? findChrome()
    : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
const PANEL_ORIGIN = new URL(PANEL_URL).origin;
const SCREENSHOTS = {
  before: path.join(TASK_DIR, 'SYNTHETIC-before.png'),
  after: path.join(TASK_DIR, 'SYNTHETIC-after.png'),
};
const PREVIOUS_HELPER_SOURCE = String.raw`const { PANEL_URL } = require('./dounai-account');

async function dismissDounaiNotice(page, { timeoutMs = 30000 } = {}) {
  const url = new URL(page.url());
  const panel = new URL(PANEL_URL);
  if (url.origin !== panel.origin || url.pathname !== panel.pathname) return false;
  if (await page.title() === 'Just a moment...') return false;
  const button = page.getByRole('button', { name: /^好的[，,]\s*我知道了$/ });
  if (await button.count() > 1) return false;
  try {
    await button.waitFor({ state: 'visible', timeout: Math.max(1, Math.min(timeoutMs, 3000)) });
  } catch (error) {
    if (error.name === 'TimeoutError') return false;
    throw error;
  }
  if (await button.count() !== 1 || !await button.isVisible() || !await button.isEnabled()) return false;
  const notice = button.locator('xpath=ancestor::*[not(self::body) and not(self::html) and .//*[normalize-space(.)="消息提示"]][1]');
  if (await notice.count() !== 1 || !await notice.isVisible()) return false;
  const heading = notice.getByText('消息提示', { exact: true });
  if (await heading.count() !== 1 || !await heading.isVisible()) return false;
  if (await notice.locator('input:not([type="hidden"]), textarea, [contenteditable="true"], #checkin-captcha-modal').count()) return false;
  const container = await notice.elementHandle();
  try {
    await button.click({ timeout: timeoutMs });
    await container.waitForElementState('hidden', { timeout: timeoutMs });
  } finally {
    await container.dispose();
  }
  return true;
}

module.exports = { dismissDounaiNotice };`;
const SUCCESSFUL_RESULT_MODAL = {
  resultModal: true,
  noticeHeading: false,
  noticeText: '签到成功，奖励265MB、1豆丁，延长1.76小时。',
  noticeLinks: false,
  ackButton: false,
  closeButton: false,
};

let browserContext;
let profileDir;

test.before(async () => {
  assert.ok(TEST_ACCOUNT, 'Set DOUNAI_TEST_ACCOUNT to a test username.');
  assert.ok(fs.existsSync(CHROME_EXECUTABLE), `System Chrome not found: ${CHROME_EXECUTABLE}`);
  fs.mkdirSync(TASK_DIR, { recursive: true });
  profileDir = fs.mkdtempSync(path.join(TASK_DIR, 'profile-notice-'));
  browserContext = await chromium.launchPersistentContext(profileDir, {
    executablePath: CHROME_EXECUTABLE,
    headless: false,
    timeout: 30000,
    serviceWorkers: 'block',
    args: [
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--no-first-run',
      '--disable-default-apps',
    ],
  });
});

test.after(async () => {
  try {
    if (browserContext) await browserContext.close();
  } finally {
    if (profileDir) fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

function buildNoticeMarkup(spec, index) {
  const id = spec.resultModal ? `result-${index}` : `notice-${index}`;
  const className = spec.resultModal ? 'modal' : 'overlay';
  const initialStyle = spec.noticeInitiallyHidden ? ' style="display: none;"' : '';
  const heading = spec.noticeHeading === false
    ? ''
    : `<h2>${escapeHtml(spec.noticeHeading ?? 'Clash系更新订阅提醒')}</h2>`;
  const closeButton = spec.closeButton === false
    ? ''
    : `<button id="${id}-x" data-notice-control="x" aria-label="${escapeHtml(spec.closeLabel ?? '关闭通知')}">${escapeHtml(spec.closeText ?? '×')}</button>`;
  const acknowledgement = spec.ackButton === false
    ? ''
    : `<button id="${id}-ack" data-notice-control="ack">${escapeHtml(spec.noticeButton ?? '我知道了')}</button>`;
  return [
    `<div id="${id}" class="${className}" role="dialog" aria-modal="true" data-notice-root="true"${initialStyle}>`,
    '<section class="notice">',
    heading,
    `<p>${escapeHtml(spec.noticeText ?? 'SYNTHETIC fixture announcement. No live account or site data.')}</p>`,
    spec.noticeLinks === false
      ? ''
      : '<a id="notice-source" href="https://wiki2.doubledou.win/zh/update_index">更新源</a><a id="notice-tutorial" href="https://wiki2.doubledou.win/zh/tutorial">查看更新教程</a>',
    spec.noticeInput ? '<form><input aria-label="verification code"></form>' : '',
    closeButton,
    acknowledgement,
    '</section>',
    '</div>',
  ].join('\n');
}

function panelHtml(fixture = {}) {
  const notices = fixture.noticeAfterCheckin
    ? [fixture.noticeAfterCheckin]
    : fixture.notice === false ? [] : (fixture.notices || [fixture]);
  const noticeMarkup = notices.map(buildNoticeMarkup).join('\n');
  const noticeTemplate = noticeMarkup
    ? `<template id="notice-template">${noticeMarkup}</template>`
    : '';
  const delayedNotice = fixture.noticeInsertDelayMs !== undefined || Boolean(fixture.noticeAfterCheckin);
  const notice = noticeMarkup && !delayedNotice ? noticeMarkup : '';
  const hideDelay = fixture.noticeHideDelayMs ?? 120;
  const initialDone = Boolean(fixture.initialDone);
  const accountName = fixture.loggedIn === false ? 'waiting-for-login' : (fixture.accountName ?? TEST_ACCOUNT);
  const loginAccount = JSON.stringify(fixture.loginAccount ?? TEST_ACCOUNT);
  const loginScript = fixture.loggedIn === false
    ? [
      `setTimeout(() => { document.querySelector('.user-name-title').textContent = 'Hi! ' + ${loginAccount};`,
      'if (!document.querySelector(\'a[href="/user/logout"]\')) { const logout = document.createElement("a"); logout.href = "/user/logout"; logout.textContent = "退出"; document.body.append(logout); }',
      'window.__events.push("login_ready"); }, ' + (fixture.loginAfterMs ?? 100) + ');',
    ].join('\n')
    : '';
  const logoutLink = fixture.loggedIn === false ? '' : '<a href="/user/logout">退出</a>';
  const checkinDisabled = initialDone ? ' disabled' : '';
  const checkinText = initialDone ? '今日已签到' : '立即签到';
  const title = fixture.security ? 'Just a moment...' : '豆奶用户面板';
  const outsideHeading = fixture.outsideHeading ? `<h2>${escapeHtml(fixture.outsideHeading)}</h2>` : '';
  const statusText = fixture.locked
    ? '<p>今日签到机会已锁定</p>'
    : fixture.security ? '<p>Verify you are human</p>' : '';
  const challenge = fixture.challengeOverlay
    ? '<div id="challenge-overlay" role="dialog" aria-modal="true" style="position:fixed;inset:0;z-index:30;background:#fff"><h2>安全验证</h2><p>Verify you are human</p></div>'
    : '';

  return [
    '<!doctype html>',
    `<html lang="zh-CN"><head><meta charset="utf-8"><title>${title}</title>`,
    '<style>',
    'body { margin: 0; min-height: 100vh; font: 16px -apple-system, sans-serif; }',
    '.synthetic-stamp { padding: 10px 14px; background: #f4e7b4; font-weight: 700; }',
    '#checkin { position: absolute; left: 32px; top: 150px; }',
    '.overlay, .modal { position: fixed; inset: 0; z-index: 10; display: flex; align-items: center; justify-content: center; background: #0008; }',
    fixture.noticePointerEventsNone ? '.overlay { pointer-events: none; }' : '',
    '.notice { width: 340px; padding: 24px; border-radius: 12px; background: white; box-shadow: 0 12px 48px #0005; }',
    '</style></head><body>',
    '<div class="synthetic-stamp">SYNTHETIC TEST FIXTURE</div>',
    `<div class="user-name-title">Hi! ${escapeHtml(accountName)}</div>`,
    logoutLink,
    statusText,
    `<button id="checkin"${checkinDisabled}>${checkinText}</button>`,
    outsideHeading,
    noticeTemplate,
    notice,
    challenge,
    '<script>',
    'window.__events = [];',
    'window.__ackClicks = 0; window.__noticeCloseClicks = 0; window.__xCloseClicks = 0;',
    'window.__checkinClicks = 0; window.__linkClicks = 0; window.__noticeVisibleAtCheckin = null;',
    'document.addEventListener("click", (event) => {',
    '  if (event.target.closest("a[href^=\\"https://\\"]")) window.__linkClicks += 1;',
    '  const button = event.target.closest("[data-notice-control]"); if (!button) return;',
    '  event.preventDefault(); const root = button.closest("[data-notice-root]");',
    '  const kind = button.dataset.noticeControl; window.__noticeCloseClicks += 1;',
    '  if (kind === "ack") { window.__ackClicks += 1; window.__events.push("notice_ack"); }',
    '  else { window.__xCloseClicks += 1; window.__events.push("notice_x"); }',
    '  button.remove();',
    fixture.accountAfterClose
      ? `  document.querySelector('.user-name-title').textContent = 'Hi! ' + ${JSON.stringify(fixture.accountAfterClose)};`
      : '',
    hideDelay < 0
      ? ''
      : `  setTimeout(() => { ${fixture.noticeHideMode === 'remove' ? 'root.remove();' : 'root.style.display = "none";'} window.__events.push("notice_hidden"); }, ${hideDelay});`,
    '});',
    fixture.noticeInsertDelayMs === undefined || fixture.notice === false || fixture.noticeAfterCheckin
      ? ''
      : 'setTimeout(() => document.body.append(document.querySelector("#notice-template").content.cloneNode(true)), ' + fixture.noticeInsertDelayMs + ');',
    fixture.noticeVisibleDelayMs === undefined || fixture.notice === false
      ? ''
      : 'setTimeout(() => { document.querySelector("[data-notice-root]").style.display = "flex"; window.__events.push("notice_visible"); }, ' + fixture.noticeVisibleDelayMs + ');',
    'document.querySelector("#checkin")?.addEventListener("click", (event) => {',
    '  window.__checkinClicks += 1; window.__events.push("checkin");',
    '  const overlay = document.querySelector("[data-notice-root]");',
    '  window.__noticeVisibleAtCheckin = Boolean(overlay && getComputedStyle(overlay).display !== "none");',
    '  event.currentTarget.disabled = true; event.currentTarget.textContent = "今日已签到";',
    fixture.noticeAfterCheckin
      ? '  document.body.append(document.querySelector("#notice-template").content.cloneNode(true));'
      : '',
    '});',
    loginScript,
    '</script></body></html>',
  ].join('\n');
}

async function installFixtureRoute(target, fixture, requests) {
  await target.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === PANEL_ORIGIN && url.pathname === new URL(PANEL_URL).pathname) {
      requests.servedUrls.push(url.href);
      await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: panelHtml(fixture) });
      return;
    }
    requests.blockedUrls.push(url.href);
    await route.abort('blockedbyclient');
  });
}

async function withArbitraryRoute(url, fixture, callback) {
  const page = await browserContext.newPage();
  const requests = { servedUrls: [], blockedUrls: [] };
  await page.route('**/*', async (route) => {
    const rawUrl = route.request().url();
    requests.servedUrls.push(rawUrl);
    await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: panelHtml(fixture) });
  });
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    return await callback(page, requests);
  } finally {
    await page.close();
  }
}

function assertOnlyFixtureServed(servedUrls) {
  assert.ok(servedUrls.length > 0, 'the test must load the local panel fixture');
  for (const rawUrl of servedUrls) {
    const url = new URL(rawUrl);
    assert.equal(url.origin, PANEL_ORIGIN);
    assert.equal(url.pathname, new URL(PANEL_URL).pathname);
  }
}

async function withPageFixture(fixture, callback) {
  const page = await browserContext.newPage();
  const requests = { servedUrls: [], blockedUrls: [] };
  await installFixtureRoute(page, fixture, requests);
  try {
    return await callback(page, requests);
  } finally {
    await page.close();
  }
}

async function pageEvidence(page) {
  return page.evaluate(() => ({
    ackClicks: window.__ackClicks,
    noticeCloseClicks: window.__noticeCloseClicks,
    xCloseClicks: window.__xCloseClicks,
    checkinClicks: window.__checkinClicks,
    linkClicks: window.__linkClicks,
    noticeVisibleAtCheckin: window.__noticeVisibleAtCheckin,
    noticeCount: document.querySelectorAll('[data-notice-root]').length,
    noticeDisplay: [...document.querySelectorAll('[data-notice-root]')]
      .map((element) => getComputedStyle(element).display),
    accountName: document.querySelector('.user-name-title')?.textContent,
    events: window.__events,
  }));
}

async function assertDelayedNoticeSignin(fixture, expectedEvents) {
  await withPageFixture({ ...fixture, clickMode: 'signed' }, async (page, requests) => {
    const result = await runDounaiSignin(page, {
      expectedAccount: TEST_ACCOUNT,
      timeoutMs: 1500,
    });
    const evidence = await pageEvidence(page);

    assert.equal(result.status, 'signed');
    assert.equal(result.ok, true);
    assert.equal(evidence.ackClicks, 1);
    assert.equal(evidence.checkinClicks, 1);
    assert.equal(evidence.noticeVisibleAtCheckin, false);
    assert.deepEqual(evidence.events, expectedEvents);
    assertOnlyFixtureServed(requests.servedUrls);
  });
}

test('Clash subscription notice closes its original overlay before the one sign-in click', async () => {
  await withPageFixture({ clickMode: 'signed' }, async (page, requests) => {
    await page.goto(PANEL_URL, { waitUntil: 'domcontentloaded' });
    await page.screenshot({ path: SCREENSHOTS.before });

    const result = await runDounaiSignin(page, { expectedAccount: TEST_ACCOUNT, timeoutMs: 3000 });
    await page.screenshot({ path: SCREENSHOTS.after });
    const evidence = await pageEvidence(page);

    assert.equal(result.status, 'signed');
    assert.equal(result.ok, true);
    assert.equal(evidence.ackClicks, 1);
    assert.equal(evidence.checkinClicks, 1);
    assert.equal(evidence.noticeVisibleAtCheckin, false);
    assert.equal(evidence.noticeDisplay[0], 'none');
    assert.equal(evidence.noticeCount, 1);
    assert.equal(evidence.linkClicks, 0);
    assert.equal(evidence.noticeCloseClicks, 1);
    assert.deepEqual(evidence.events, ['notice_ack', 'notice_hidden', 'checkin']);
    assertOnlyFixtureServed(requests.servedUrls);
  });

  assert.ok(fs.statSync(SCREENSHOTS.before).size > 0);
  assert.ok(fs.statSync(SCREENSHOTS.after).size > 0);
});

test('an already-signed account stays successful when an unsafe result modal remains open', async () => {
  await withPageFixture({ ...SUCCESSFUL_RESULT_MODAL, initialDone: true }, async (page, requests) => {
    const result = await runDounaiSignin(page, { expectedAccount: TEST_ACCOUNT, timeoutMs: 500 });
    const evidence = await pageEvidence(page);

    assert.equal(result.ok, true);
    assert.equal(result.status, 'already_done');
    assert.equal(result.details.noticeWarning.code, 'notice_requires_user');
    assert.equal(result.details.noticeError, undefined);
    assert.equal(evidence.checkinClicks, 0);
    assert.equal(evidence.noticeCloseClicks, 0);
    assert.equal(evidence.noticeDisplay[0], 'flex');
    assertOnlyFixtureServed(requests.servedUrls);
  });
});

test('confirmed sign-in stays successful when an unsafe result modal appears after the click', async () => {
  await withPageFixture({
    notice: false,
    noticeAfterCheckin: SUCCESSFUL_RESULT_MODAL,
  }, async (page, requests) => {
    const result = await runDounaiSignin(page, { expectedAccount: TEST_ACCOUNT, timeoutMs: 500 });
    const evidence = await pageEvidence(page);

    assert.equal(result.ok, true);
    assert.equal(result.status, 'signed');
    assert.equal(result.details.noticeWarning.code, 'notice_requires_user');
    assert.equal(result.details.noticeError, undefined);
    assert.equal(evidence.checkinClicks, 1);
    assert.equal(evidence.noticeCloseClicks, 0);
    assert.equal(evidence.noticeDisplay[0], 'flex');
    assertOnlyFixtureServed(requests.servedUrls);
  });
});

test('an unsafe result modal without a confirmed done state cannot report success', async () => {
  await withPageFixture(SUCCESSFUL_RESULT_MODAL, async (page, requests) => {
    const result = await runDounaiSignin(page, { expectedAccount: TEST_ACCOUNT, timeoutMs: 500 });
    const evidence = await pageEvidence(page);

    assert.equal(result.ok, false);
    assert.equal(result.status, 'unexpected_response');
    assert.equal(result.details.noticeError, 'notice_requires_user');
    assert.equal(result.details.noticeWarning, undefined);
    assert.equal(evidence.checkinClicks, 0);
    assert.equal(evidence.noticeCloseClicks, 0);
    assert.equal(evidence.noticeDisplay[0], 'flex');
    assertOnlyFixtureServed(requests.servedUrls);
  });
});

test('completion evidence recognizes the real footer button but rejects unrelated, hidden, ambiguous and nonexact markers', async () => {
  await withPageFixture({ notice: false, initialDone: true }, async (page, requests) => {
    await page.goto(PANEL_URL);
    assert.equal(await readDounaiState(page, TEST_ACCOUNT), 'already_done');
    await page.locator('#checkin').evaluate(el => { el.outerHTML = '<div class="checkin-footer-bar"><button class="checkin-action-btn checkin-action-disabled" disabled><i class="icon">check_circle</i> 今日已签到</button></div>'; });
    assert.equal(await readDounaiState(page, TEST_ACCOUNT), 'already_done');
    const footer = page.locator('.checkin-footer-bar');
    await footer.evaluate(el => { el.insertAdjacentHTML('afterend', '<button disabled>今日已签到</button>'); el.style.visibility = 'hidden'; });
    assert.equal(await readDounaiState(page, TEST_ACCOUNT), 'unexpected_response');
    await footer.evaluate(el => { el.style.visibility = 'visible'; el.firstElementChild.textContent = '尚未今日已签到'; });
    assert.equal(await readDounaiState(page, TEST_ACCOUNT), 'unexpected_response');
    await footer.evaluate(el => { el.firstElementChild.textContent = '今日已签到'; el.append(el.firstElementChild.cloneNode(true)); });
    assert.equal(await readDounaiState(page, TEST_ACCOUNT), 'unexpected_response');
    assert.equal((await pageEvidence(page)).checkinClicks, 0);
    assertOnlyFixtureServed(requests.servedUrls);
  });
});

test('completion evidence captures readable notice context or the button and retains a screenshot failure warning', async () => {
  await withPageFixture({ ...SUCCESSFUL_RESULT_MODAL, initialDone: true }, async (page, requests) => {
    await page.goto(PANEL_URL);
    const baseDir = fs.mkdtempSync(path.join(TASK_DIR, 'success-evidence-'));
    try {
      const capture = noticeWarning => captureSuccessEvidence(page, { baseDir, date: '2026-12-02', noticeWarning });
      const context = await capture(true);
      assert.equal(context.screenshotKind, 'notice_context');
      assert.equal(context.completionEvidence.text, '今日已签到');
      assert.equal(context.completionEvidence.disabled, true);
      const contextImage = fs.readFileSync(path.join(baseDir, context.screenshot));
      assert.equal(contextImage.readUInt32BE(16), page.viewportSize().width);
      assert.equal(contextImage.readUInt32BE(20), page.viewportSize().height);
      assert.equal((await pageEvidence(page)).noticeCloseClicks, 0);
      await page.locator('[data-notice-root]').evaluate(el => { el.style.display = 'none'; }); // Simulate a later clear page in the local fixture.
      const button = await capture(false);
      assert.equal(button.screenshotKind, 'checkin_button');
      const buttonImage = fs.readFileSync(path.join(baseDir, button.screenshot));
      assert.ok(buttonImage.readUInt32BE(16) < contextImage.readUInt32BE(16));
      const screenshot = page.screenshot;
      page.screenshot = async () => { throw new Error('fixture screenshot failure'); };
      const failed = await capture(true);
      page.screenshot = screenshot;
      assert.equal(failed.completionEvidence.disabled, true);
      assert.ok(failed.screenshotWarning);
      assert.equal(failed.screenshot, undefined);
      assert.equal((await pageEvidence(page)).checkinClicks, 0);
      assertOnlyFixtureServed(requests.servedUrls);
    } finally { fs.rmSync(baseDir, { recursive: true, force: true }); }
  });
});

test('already-signed state closes the notice and makes no sign-in click', async () => {
  await withPageFixture({ initialDone: true }, async (page, requests) => {
    const result = await runDounaiSignin(page, { expectedAccount: TEST_ACCOUNT, timeoutMs: 1000 });
    const evidence = await pageEvidence(page);

    assert.equal(result.status, 'already_done');
    assert.equal(result.ok, true);
    assert.equal(evidence.ackClicks, 1);
    assert.equal(evidence.checkinClicks, 0);
    assert.deepEqual(evidence.events, ['notice_ack', 'notice_hidden']);
    assertOnlyFixtureServed(requests.servedUrls);
  });
});

test('without a notice, sign-in keeps one original click and adds no acknowledgement click', async () => {
  await withPageFixture({ notice: false }, async (page, requests) => {
    const result = await runDounaiSignin(page, { expectedAccount: TEST_ACCOUNT, timeoutMs: 1000 });
    const evidence = await pageEvidence(page);

    assert.equal(result.status, 'signed');
    assert.equal(evidence.ackClicks, 0);
    assert.equal(evidence.checkinClicks, 1);
    assert.deepEqual(evidence.events, ['checkin']);
    assertOnlyFixtureServed(requests.servedUrls);
  });
});

test('sign-in waits for a notice inserted after panel readiness', async () => {
  await assertDelayedNoticeSignin({ noticeInsertDelayMs: 200 }, ['notice_ack', 'notice_hidden', 'checkin']);
});

test('sign-in waits for an initially hidden notice to become visible', async () => {
  await assertDelayedNoticeSignin(
    { noticeInitiallyHidden: true, noticeVisibleDelayMs: 200 },
    ['notice_visible', 'notice_ack', 'notice_hidden', 'checkin'],
  );
});

test('notice helper returns false when no notice appears and clicks nothing', async () => {
  await withPageFixture({ notice: false }, async (page, requests) => {
    await page.goto(PANEL_URL, { waitUntil: 'domcontentloaded' });
    assert.equal(await dismissDounaiNotice(page, { timeoutMs: 300 }), false);
    const evidence = await pageEvidence(page);

    assert.equal(evidence.ackClicks, 0);
    assert.equal(evidence.checkinClicks, 0);
    assert.deepEqual(evidence.events, []);
    assertOnlyFixtureServed(requests.servedUrls);
  });
});

test('previous acknowledgement selector cannot close the Clash notice', async () => {
  const oldModule = { exports: {} };
  const oldRequire = (specifier) => specifier === './dounai-account' ? { PANEL_URL } : require(specifier);
  new Function('require', 'module', 'exports', PREVIOUS_HELPER_SOURCE)(oldRequire, oldModule, oldModule.exports);

  await withPageFixture({}, async (page, requests) => {
    await page.goto(PANEL_URL, { waitUntil: 'domcontentloaded' });
    assert.equal(await oldModule.exports.dismissDounaiNotice(page, { timeoutMs: 300 }), false);
    const evidence = await pageEvidence(page);
    assert.equal(evidence.noticeCloseClicks, 0);
    assert.equal(evidence.noticeDisplay[0], 'flex');
    assertOnlyFixtureServed(requests.servedUrls);
  });
});

test('ordinary announcement, notification, reminder, message and warm-tip titles close', async () => {
  for (const noticeHeading of ['Clash系更新订阅提醒', '公告', '更新通知', '消息中心', '温馨提示']) {
    await withPageFixture({ noticeHeading }, async (page, requests) => {
      await page.goto(PANEL_URL, { waitUntil: 'domcontentloaded' });
      assert.equal(await dismissDounaiNotice(page, { timeoutMs: 800 }), true, noticeHeading);
      const evidence = await pageEvidence(page);
      assert.equal(evidence.noticeCloseClicks, 1, noticeHeading);
      assert.equal(evidence.noticeDisplay[0], 'none', noticeHeading);
      assert.equal(evidence.linkClicks, 0, noticeHeading);
      assertOnlyFixtureServed(requests.servedUrls);
    });
  }
});

test('X with aria-label and a plain 关闭 action are recognized as close controls', async () => {
  const cases = [
    { ackButton: false, closeButton: true, closeText: '×', closeLabel: '关闭通知' },
    { closeButton: false, noticeButton: '关闭' },
  ];
  for (const fixture of cases) {
    await withPageFixture(fixture, async (page, requests) => {
      await page.goto(PANEL_URL, { waitUntil: 'domcontentloaded' });
      assert.equal(await dismissDounaiNotice(page, { timeoutMs: 800 }), true);
      const evidence = await pageEvidence(page);
      assert.equal(evidence.noticeCloseClicks, 1);
      assert.equal(evidence.xCloseClicks, fixture.closeButton ? 1 : 0);
      assert.equal(evidence.noticeDisplay[0], 'none');
      assert.equal(evidence.linkClicks, 0);
      assertOnlyFixtureServed(requests.servedUrls);
    });
  }
});

test('unsafe or unrelated notice actions require a user and do not sign in', async () => {
  const cases = [
    { noticeHeading: '账户资料' },
    { ackButton: false, closeButton: false, noticeButton: '立即更新' },
    { noticeInput: true },
    { noticeHeading: false, outsideHeading: '通知' },
    { noticeHeading: '订单提醒', noticeText: '确认支付后才可继续' },
    { noticeHeading: '登录提醒', noticeText: '登录已过期，请先登录' },
    { noticeHeading: '验证码提醒', noticeText: '请输入验证码' },
    { noticeHeading: '操作提醒', noticeText: '确认删除此记录' },
    { challengeOverlay: true },
  ];
  for (const fixture of cases) {
    await withPageFixture(fixture, async (page, requests) => {
      await page.goto(PANEL_URL, { waitUntil: 'domcontentloaded' });
      await assert.rejects(dismissDounaiNotice(page, { timeoutMs: 300 }), { code: 'notice_requires_user' });
      const evidence = await pageEvidence(page);
      assert.equal(evidence.noticeCloseClicks, 0);
      assert.equal(evidence.linkClicks, 0);
      assert.equal(evidence.checkinClicks, 0);
      assertOnlyFixtureServed(requests.servedUrls);
    });
  }
});

test('helper stays on exact panel origin and path', async () => {
  for (const url of ['https://dounai.pro/user/other', 'https://notice.invalid/user/panel']) {
    await withArbitraryRoute(url, {}, async (page, requests) => {
      assert.equal(await dismissDounaiNotice(page, { timeoutMs: 300 }), false);
      const evidence = await pageEvidence(page);
      assert.equal(evidence.noticeCloseClicks, 0);
      assert.equal(evidence.checkinClicks, 0);
      assert.equal(requests.servedUrls.length, 1);
    });
  }
});

test('three ordinary notices close; a fourth remains open and raises a user-required error', async () => {
  await withPageFixture({ notices: [{}, {}, {}] }, async (page, requests) => {
    await page.goto(PANEL_URL, { waitUntil: 'domcontentloaded' });
    assert.equal(await dismissDounaiNotice(page, { timeoutMs: 1200 }), true);
    const evidence = await pageEvidence(page);
    assert.equal(evidence.noticeCloseClicks, 3);
    assert.deepEqual(evidence.noticeDisplay, ['none', 'none', 'none']);
    assertOnlyFixtureServed(requests.servedUrls);
  });

  await withPageFixture({ notices: [{}, {}, {}, {}] }, async (page, requests) => {
    await page.goto(PANEL_URL, { waitUntil: 'domcontentloaded' });
    await assert.rejects(dismissDounaiNotice(page, { timeoutMs: 1200 }), { code: 'notice_requires_user' });
    const evidence = await pageEvidence(page);
    assert.equal(evidence.noticeCloseClicks, 3);
    assert.equal(evidence.noticeDisplay.filter((display) => display === 'flex').length, 1);
    assertOnlyFixtureServed(requests.servedUrls);
  });
});

test('security verification and site lock stop before acknowledgement and sign-in', async () => {
  for (const fixture of [{ security: true }, { locked: true }]) {
    await withPageFixture(fixture, async (page, requests) => {
      const result = await runDounaiSignin(page, { expectedAccount: TEST_ACCOUNT, timeoutMs: 500 });
      const evidence = await pageEvidence(page);

      assert.equal(result.ok, false);
      assert.ok(['verification_required', 'blocked'].includes(result.status));
      assert.equal(evidence.ackClicks, 0);
      assert.equal(evidence.checkinClicks, 0);
      assert.deepEqual(evidence.events, []);
      assertOnlyFixtureServed(requests.servedUrls);
    });
  }
});

test('if the close button disappears but its original overlay remains visible, sign-in stops', async () => {
  await withPageFixture({ noticeHideDelayMs: -1 }, async (page, requests) => {
    const result = await runDounaiSignin(page, { expectedAccount: TEST_ACCOUNT, timeoutMs: 1000 });
    const evidence = await pageEvidence(page);

    assert.equal(result.ok, false);
    assert.equal(result.status, 'unexpected_response');
    assert.equal(evidence.ackClicks, 1);
    assert.equal(evidence.checkinClicks, 0);
    assert.deepEqual(evidence.events, ['notice_ack']);
    assertOnlyFixtureServed(requests.servedUrls);
  });
});

test('a nonblocking unknown notice cannot start sign-in when close safety requires a user', async () => {
  await withPageFixture({
    noticeHeading: '账户资料',
    noticePointerEventsNone: true,
  }, async (page, requests) => {
    const result = await runDounaiSignin(page, { expectedAccount: TEST_ACCOUNT, timeoutMs: 800 });
    const evidence = await pageEvidence(page);
    assert.equal(result.ok, false);
    assert.equal(result.status, 'unexpected_response');
    assert.equal(evidence.noticeCloseClicks, 0);
    assert.equal(evidence.checkinClicks, 0);
    assertOnlyFixtureServed(requests.servedUrls);
  });
});

test('wrong account is rejected before notice handling; account change after close prevents sign-in', async () => {
  await withPageFixture({ accountName: 'someone-else' }, async (page, requests) => {
    const result = await runDounaiSignin(page, { expectedAccount: TEST_ACCOUNT, timeoutMs: 600 });
    const evidence = await pageEvidence(page);
    assert.equal(result.status, 'account_mismatch');
    assert.equal(evidence.noticeCloseClicks, 0);
    assert.equal(evidence.checkinClicks, 0);
    assertOnlyFixtureServed(requests.servedUrls);
  });

  await withPageFixture({ accountAfterClose: 'someone-else' }, async (page, requests) => {
    const result = await runDounaiSignin(page, { expectedAccount: TEST_ACCOUNT, timeoutMs: 1000 });
    const evidence = await pageEvidence(page);
    assert.equal(result.ok, false);
    assert.equal(result.status, 'account_mismatch');
    assert.equal(evidence.accountName, 'Hi! someone-else');
    assert.equal(evidence.noticeCloseClicks, 1);
    assert.equal(evidence.checkinClicks, 0);
    assertOnlyFixtureServed(requests.servedUrls);
  });
});

test('waitForLogin accepts the configured account, closes its delayed notice and never signs in', async () => {
  await withPageFixture({ loggedIn: false, loginAfterMs: 60, noticeInsertDelayMs: 200 }, async (page, requests) => {
    const result = await waitForLogin(page, TEST_ACCOUNT, 2500);
    const evidence = await pageEvidence(page);

    assert.equal(result.status, 'logged_in');
    assert.equal(result.ok, true);
    assert.equal(evidence.ackClicks, 1);
    assert.equal(evidence.checkinClicks, 0);
    assert.deepEqual(evidence.events, ['login_ready', 'notice_ack', 'notice_hidden']);
    assertOnlyFixtureServed(requests.servedUrls);
  });
});

test('waitForLogin rechecks expectedAccount after closing a notice', async () => {
  await withPageFixture({ accountAfterClose: 'someone-else', noticeHideDelayMs: 15 }, async (page, requests) => {
    const result = await waitForLogin(page, TEST_ACCOUNT, 1500);
    const evidence = await pageEvidence(page);

    assert.equal(result.status, 'auth_required');
    assert.equal(result.ok, false);
    assert.equal(evidence.accountName, 'Hi! someone-else');
    assert.equal(evidence.ackClicks, 1);
    assert.equal(evidence.checkinClicks, 0);
    assert.deepEqual(evidence.events, ['notice_ack', 'notice_hidden']);
    assertOnlyFixtureServed(requests.servedUrls);
  });
});
