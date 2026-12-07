#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const playwrightPath = process.env.PLAYWRIGHT_MODULE
  || '/Applications/ChatGPT.app/Contents/Resources/cua_node/lib/node_modules/playwright';
const { chromium } = require(playwrightPath);

const home = process.env.ROUNDTABLE_HOME || path.join(os.homedir(), '.roundtable');
const hub = (process.env.RT_HUB || `http://127.0.0.1:${process.env.ROUNDTABLE_PORT || 8791}`).replace(/\/+$/, '');
const token = fs.readFileSync(path.join(home, 'token.txt'), 'utf8').trim();
const screenshot = process.env.ROUNDTABLE_UI_SCREENSHOT || path.join(os.tmpdir(), 'roundtable-ui-smoke.png');
const edgePath = '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge';
const chromiumExecutable = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
  || (fs.existsSync(edgePath) ? edgePath : chromium.executablePath());

async function main() {
  const browser = await chromium.launch({
    headless: true,
    executablePath: chromiumExecutable,
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 980 } });
    await page.goto(`${hub}/?token=${encodeURIComponent(token)}`, { waitUntil: 'networkidle' });

    await page.locator('.room-item').first().click();
    await page.locator('#members .mem').first().waitFor();
    assert.ok(await page.locator('#members .mem').count() >= 3, '成员头像未渲染');

    await page.locator('#input').fill('@');
    await page.locator('#mentionMenu').waitFor({ state: 'visible' });
    const menu = await page.locator('#mentionMenu').innerText();
    for (const expected of ['所有人', 'ChatGPT', 'DSH', 'Hermes']) {
      assert.ok(menu.includes(expected), `@ 菜单缺少 ${expected}`);
    }

    await page.locator('#input').press('Enter');
    assert.equal(await page.locator('#input').inputValue(), '@所有人 ', '未能选择 @所有人');
    await page.locator('#input').pressSequentially('@');
    await page.locator('#mentionMenu').waitFor({ state: 'visible' });
    const repeatedMenu = await page.locator('#mentionMenu').innerText();
    for (const expected of ['所有人', 'ChatGPT', 'DSH', 'Hermes']) {
      assert.ok(repeatedMenu.includes(expected), `选中 @所有人 后再输入 @，菜单缺少 ${expected}`);
    }
    await page.locator('#tokenbox').evaluate((el) => { el.value = '••••••••'; });
    fs.mkdirSync(path.dirname(screenshot), { recursive: true });
    await page.screenshot({ path: screenshot, fullPage: true });

    await page.locator('#input').fill('@Herm');
    await page.locator('#mentionMenu').waitFor({ state: 'visible' });
    await page.locator('#input').press('Enter');
    assert.equal(await page.locator('#input').inputValue(), '@Hermes ', '键盘选择后未插入 @显示名');

    await page.locator('#input').fill('请@Herm');
    await page.locator('#mentionMenu').waitFor({ state: 'visible' });
    assert.match(await page.locator('#mentionMenu').innerText(), /Hermes/, '中文正文后紧跟 @ 时未弹出菜单');

    await page.locator('#input').fill('@Hermes 手工输入名称');
    assert.match(await page.locator('#composerHint').innerText(), /将唤醒：@Hermes/);

    await page.locator('#input').fill('@所有人 路由测试');
    assert.match(await page.locator('#composerHint').innerText(), /将唤醒：@所有人/);

    await page.locator('#input').fill('普通消息');
    assert.match(await page.locator('#composerHint').innerText(), /未点名：消息只留档/);

    const avatars = await page.locator('#members img').evaluateAll((els) =>
      els.map((el) => ({
        src: el.getAttribute('src') || '',
        radius: getComputedStyle(el).borderRadius,
      })));
    assert.ok(avatars.length >= 3, '成员头像数量不正确');
    assert.ok(avatars.every((item) => item.src.startsWith('/assets/avatars/')), '头像未使用资源映射');
    assert.ok(avatars.every((item) => item.radius === '50%'), '头像不是圆形');

    console.log(`✅ @ 菜单、@所有人、最新成员与头像均正常`);
    console.log(`✅ 截图: ${screenshot}`);
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error(`❌ UI 冒烟失败: ${String(error && error.stack || error)}`);
  process.exit(1);
});
