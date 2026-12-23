const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

for (const platform of ['web', 'app']) {
  const load = async () => import('data:text/javascript;base64,' + Buffer.from(fs.readFileSync(path.join(__dirname, '../../', platform, 'src/utils/messageMerge.js'), 'utf8')).toString('base64'));
  test(`${platform}: legacy echo replaces pending thumbs-up despite null fields`, async () => {
    const { mergeMessage } = await load();
    const pending = { id: 'opt_1', from: 'me', kind: 'text', text: '👍', pending: true };
    const saved = { id: 'saved_1', from: 'me', kind: 'text', text: '👍', uri: null, replyTo: null };
    const result = mergeMessage([pending], saved);
    assert.equal(result.length, 1);
    assert.equal(result[0].id, 'saved_1');
    assert.equal(result[0].pending, false);
  });
  test(`${platform}: exact correlation handles out-of-order repeated messages`, async () => {
    const { mergeMessage } = await load();
    const pending = id => ({ id, from: 'me', kind: 'text', text: 'hello', pending: true });
    let result = [pending('opt_1'), pending('opt_2')];
    result = mergeMessage(result, { id: 'saved_2', clientMessageId: 'opt_2', from: 'me', kind: 'text', text: 'hello' });
    assert.equal(result[0].id, 'opt_1');
    assert.equal(result[1].id, 'saved_2');
    result = mergeMessage(result, { id: 'saved_1', clientMessageId: 'opt_1', from: 'me', kind: 'text', text: 'hello' });
    assert.equal(result.length, 2);
    assert.ok(result.every(m => !m.pending));
  });
  test(`${platform}: duplicate event and history cannot retain pending copy`, async () => {
    const { mergeMessage, mergeHistory } = await load();
    const saved = { id: 'saved', clientMessageId: 'opt', from: 'me', kind: 'image', uri: 'https://example.com/a.gif', text: null };
    const pending = { id: 'opt', from: 'me', kind: 'image', uri: saved.uri, pending: true };
    assert.equal(mergeMessage([saved, pending], saved).length, 1);
    let result = mergeHistory([pending], [saved]);
    result = mergeMessage(result, saved);
    assert.equal(result.length, 1);
    assert.equal(result[0].id, 'saved');
    assert.equal(result[0].pending, false);
  });
  test(`${platform}: identical real messages remain distinct and receipts survive stale history`, async () => {
    const { mergeHistory } = await load();
    const saved = { id: 'first', from: 'me', kind: 'text', text: 'hello', deliveredTo: ['receiver'] };
    const result = mergeHistory([saved], [{ ...saved, deliveredTo: [] }, { ...saved, id: 'second', deliveredTo: [] }]);
    assert.equal(result.length, 2);
    assert.deepEqual(result[0].deliveredTo, ['receiver']);
  });
}
