const { PANEL_URL } = require('./dounai-account');

async function visibleDialog(page) {
  const handle = await page.evaluateHandle(() => {
    const visible = e => e.getClientRects().length && !['hidden', 'collapse'].includes(getComputedStyle(e).visibility);
    const shells = [...document.querySelectorAll('dialog[open], [role="dialog"], [aria-modal="true"], .modal, .swal2-container, .el-overlay, .el-dialog, .notice-modal, .notification-modal')]
      .filter(e => e !== document.body && e !== document.documentElement && visible(e))
      .map(e => {
        // Keep the overlay identity too: removing its content is not enough.
        while (e.parentElement && e.parentElement !== document.body && e.parentElement.matches('.overlay, .modal-overlay, .el-overlay, .swal2-container')) e = e.parentElement;
        return e;
      });
    const roots = [...new Set(shells)].filter(e => !shells.some(other => other !== e && other.contains(e)));
    const z = e => { let value = 0; for (; e && e !== document.body; e = e.parentElement) value = Math.max(value, parseInt(getComputedStyle(e).zIndex) || 0); return value; };
    // Inspect the top dialog only, never a notice behind a login/challenge.
    roots.sort((a,b) => z(a) - z(b));
    return roots.at(-1) || null;
  });
  const element = handle.asElement();
  if (!element) await handle.dispose();
  return element;
}

async function closeControl(dialog) {
  const handle = await dialog.evaluateHandle(root => {
    const visible = e => e.getClientRects().length && !['hidden', 'collapse'].includes(getComputedStyle(e).visibility);
    const headings = [...root.querySelectorAll('h1,h2,h3,h4,h5,h6,[role="heading"],.modal-title,.el-dialog__title,.swal2-title,.notice-title,.notification-title')].filter(visible);
    const title = headings.map(e => e.textContent.trim()).join(' ');
    if (!/(公告|通知|提醒|消息|訊息|温馨提示|溫馨提示|重要提示|\bannouncement\b|\bnotification\b|\bnotice\b|\breminder\b)/i.test(title)) return null;
    const text = root.innerText || '';
    if (/验证码|驗證碼|人机验证|人機驗證|安全验证|安全驗證|安全提醒|安全警告|二次认证|二次認證|两步验证|請先登|请先登|重新登[录錄入]|登[录錄入].{0,8}(?:过期|過期|失效|异常|異常)|今日.{0,12}锁定|检测到签到脚本|确认.{0,5}(?:支付|删除)|支付确认|删除确认|確認.{0,5}刪除|captcha|verif(?:y|ication)|authenticat|log\s*in|sign\s*in|payment|purchase|confirm.{0,15}delet/i.test(title + ' ' + text)) return null;
    if (root.querySelector('form,input:not([type="hidden"]),textarea,select,[contenteditable]:not([contenteditable="false"]),iframe,[data-sitekey],#checkin-captcha-modal')) return null;
    const normalize = s => (s || '').replace(/\s+/g, ' ').trim();
    const ack = /^(?:(?:好的[，,]?\s*)?(?:我知道了|知道了|明白了|了解了|知道啦)|got it|understood)[。.!！]?$/i;
    const close = /^(?:关闭|關閉|关闭通知|關閉通知|关闭公告|關閉公告|关闭弹窗|關閉彈窗|close|close notification|dismiss|dismiss notification)$/i;
    const choices = [...root.querySelectorAll('button,[role="button"],a')].filter(e => {
      if (!visible(e) || e.disabled || e.getAttribute('aria-disabled') === 'true') return false;
      if (e.tagName === 'A' && (!['', '#'].includes(e.getAttribute('href') || '') || !e.matches('[data-dismiss="modal"],[data-bs-dismiss="modal"],[role="button"]'))) return false;
      return true;
    }).map(e => {
      const text = normalize(e.textContent), label = normalize(e.getAttribute('aria-label') || e.getAttribute('title'));
      const rank = ack.test(text) ? 1 : close.test(text) || close.test(label) ? 2 :
        !label && /^[×✕✖xX]$/.test(text) && e.matches('.close,[data-dismiss="modal"],[data-bs-dismiss="modal"],button') ? 3 : 0;
      return {e, rank};
    }).filter(c => c.rank);
    choices.sort((a,b) => a.rank - b.rank);
    const best = choices.filter(c => c.rank === choices[0]?.rank);
    return best.length === 1 ? best[0].e : null;
  });
  const element = handle.asElement();
  if (!element) await handle.dispose();
  return element;
}

async function dismissNotices(page, { timeoutMs = 30000 } = {}) {
  const panel = new URL(PANEL_URL);
  const allowed = async () => {
    const url = new URL(page.url());
    return url.origin === panel.origin && url.pathname === panel.pathname && await page.title() !== 'Just a moment...';
  };
  if (!await allowed()) return false;
  const deadline = Date.now() + Math.max(1, timeoutMs);
  const waitBackdrops = async () => {
    const masks = await page.locator('.modal-backdrop:visible,.el-overlay-modal:visible').elementHandles();
    try { for (const mask of masks) await mask.waitForElementState('hidden', { timeout: Math.max(1, deadline - Date.now()) }); }
    finally { await Promise.all(masks.map(m => m.dispose())); }
  };
  let closed = 0;
  while (closed < 3 && Date.now() < deadline) {
    const appearBy = Math.min(deadline, Date.now() + 3000);
    let dialog, button;
    do {
      if (!await allowed()) {
        if (closed) throw new Error('关闭通知后页面已变化，请核验页面；未继续签到。');
        return false;
      }
      dialog = await visibleDialog(page);
      if (dialog) button = await closeControl(dialog);
      if (button || Date.now() >= appearBy) break;
      await dialog?.dispose(); dialog = null;
      await page.waitForTimeout(Math.min(100, Math.max(1, appearBy - Date.now())));
    } while (true);
    if (!dialog) {
      if (closed) {
        await waitBackdrops();
      }
      return closed > 0;
    }
    try {
      if (!button) {
        throw new Error('页面仍有无法安全关闭的弹窗，请本人处理；未继续签到。');
      }
      await button.click({ timeout: Math.max(1, deadline - Date.now()) });
      await dialog.waitForElementState('hidden', { timeout: Math.max(1, deadline - Date.now()) });
      closed++;
    } finally {
      await button?.dispose();
      await dialog.dispose();
    }
  }
  const remaining = await visibleDialog(page);
  if (remaining) { await remaining.dispose(); throw new Error('通知尚未全部关闭（每轮最多3个），未继续签到。'); }
  if (closed) await waitBackdrops();
  return closed > 0;
}

async function dismissDounaiNotice(page, options) {
  try { return await dismissNotices(page, options); }
  catch (error) { error.code = 'notice_requires_user'; throw error; }
}

module.exports = { dismissDounaiNotice };
