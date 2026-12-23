const { chromium } = require('playwright');
const fs = require('node:fs');
const test = require('node:test');
const path = require('node:path');
test('clipboard supports image files, animated GIF sources and normal text', async () => {
  const browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge' });
  try {
    const page = await browser.newPage();
    await page.addScriptTag({ content: fs.readFileSync(path.join(__dirname, '../../web/src/utils/clipboard.js'), 'utf8').replace('export function', 'function') });
    await page.evaluate(() => {
      const clip = (file, text = '', html = '') => ({
        items: file ? [{ kind: 'file', type: file.type, getAsFile: () => file }] : [],
        getData: type => type === 'text/html' ? html : text,
      });
      const png = new File(['bytes'], 'copy.png', { type: 'image/png' });
      const gif = new File(['GIF89a'], 'copy.gif', { type: 'image/gif' });
      const checks = [
        getPastedImage(clip(png)).file === png,
        getPastedImage(clip(gif)).file === gif,
        getPastedImage(clip(png, '', '<img src="https://example.com/animated.gif">')).uri === 'https://example.com/animated.gif',
        getPastedImage(clip(null, 'ordinary text')) === null,
        getPastedImage(clip(null, 'javascript:alert(1)')) === null,
        getPastedImage(clip(null, 'https://example.com/photo.webp')).uri === 'https://example.com/photo.webp',
      ];
      if (checks.some(result => !result)) throw new Error(JSON.stringify(checks));
    });
  } finally { await browser.close(); }
});

