const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
for (const platform of ['web', 'app']) {
  const load = async () => import('data:text/javascript;base64,' + Buffer.from(fs.readFileSync(path.join(__dirname, '../../', platform, 'src/utils/videoLink.js'), 'utf8')).toString('base64'));
  test(`${platform}: detects direct video URLs in text and retains signed queries`, async () => {
    const { getVideoLink } = await load();
    assert.deepEqual(getVideoLink('Watch https://example.com/clip.mp4?token=abc.'), { type: 'direct', url: 'https://example.com/clip.mp4?token=abc' });
    assert.equal(getVideoLink('https://example.com/live.m3u8').type, 'direct');
  });
  test(`${platform}: YouTube watch, short, live and share URLs embed correctly`, async () => {
    const { getVideoLink } = await load();
    for (const url of ['https://youtu.be/M7lc1UVf-VE', 'https://www.youtube.com/watch?v=M7lc1UVf-VE', 'https://m.youtube.com/shorts/M7lc1UVf-VE', 'https://youtube.com/live/M7lc1UVf-VE']) {
      assert.equal(getVideoLink(url).embedUrl, 'https://www.youtube.com/embed/M7lc1UVf-VE?playsinline=1&start=0');
    }
    assert.ok(getVideoLink('https://youtu.be/M7lc1UVf-VE?t=1m30s').embedUrl.endsWith('start=90'));
  });
  test(`${platform}: ordinary links and lookalike hosts remain plain links`, async () => {
    const { getVideoLink } = await load();
    for (const url of ['https://youtube.com.evil.test/watch?v=M7lc1UVf-VE', 'https://example.com/photo.jpg', 'hello', 'javascript:alert(1)', 'https://youtube.com/watch?v=invalid']) assert.equal(getVideoLink(url), null);
  });
}
