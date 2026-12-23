const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const mongoose = require('mongoose');
const MessageModel = require('../models/Message');

const conversationId = '111111111111111111111111';
const senderId = '222222222222222222222222';
const recipientId = '333333333333333333333333';
const messageId = '444444444444444444444444';

async function harness(member = true) {
  const handlers = {};
  const events = [];
  const writes = [];
  let connection;
  const io = {
    use() {}, on(name, fn) { if (name === 'connection') connection = fn; },
    to(room) { return { emit(event, data) { events.push({ room, event, data }); } }; },
  };
  const messages = [{ _id: messageId, conversationId }];
  const Message = {
    find(filter) {
      const query = { select() { return query; }, limit: async () => messages,
        then(resolve, reject) { return Promise.resolve(messages).then(resolve, reject); } };
      return query;
    },
    async updateMany(filter, update) { writes.push({ filter, update }); },
  };
  const Conversation = {
    find() { return { select: async () => [{ _id: conversationId }] }; },
    async findOne() { return member ? { participants: [senderId, recipientId] } : null; },
    async updateOne() {},
  };
  const modules = {
    mongoose, '../config/firebase': {}, '../models/User': { async findByIdAndUpdate() {} },
    '../models/Conversation': Conversation, '../models/Message': Message,
    '../utils/push': {},
  };
  const context = { module: { exports: {} }, require: name => modules[name], console: { log() {}, error() {} } };
  vm.runInNewContext(fs.readFileSync(require.resolve('../sockets/handlers'), 'utf8'), context);
  context.module.exports(io);
  await connection({ user: { _id: recipientId }, id: 'receiver', join() {},
    on(name, fn) { handlers[name] = fn; },
    emit(event, data) { events.push({ event, data }); }, broadcast: { emit() {} },
  });
  return { handlers, events, writes };
}

test('stored message starts Sent and delivery survives serialization/reload', () => {
  const message = new MessageModel({ conversationId, senderId, kind: 'text', text: 'hello', seenBy: [senderId] });
  assert.deepEqual(message.toClientJSON(senderId).deliveredTo, []);
  message.deliveredTo.push(recipientId);
  const reloaded = MessageModel.hydrate(message.toObject());
  assert.deepEqual(reloaded.toClientJSON(senderId).deliveredTo, [recipientId]);
  assert.deepEqual(reloaded.toClientJSON(senderId).seenBy, [senderId]);
});

test('recipient acknowledgement persists delivery and notifies sender', async () => {
  const { handlers, events, writes } = await harness();
  let ack;
  await handlers.message_delivered({ conversationId, messageIds: [messageId] }, result => { ack = result; });
  assert.equal(ack.ok, true);
  assert.equal(writes[0].update.$addToSet.deliveredTo, recipientId);
  const receipt = events.find(e => e.room === `user:${senderId}` && e.event === 'messages_delivered');
  assert.ok(receipt);
  assert.equal(receipt.data.messageIds[0], messageId);
  assert.equal(writes[0].update.$addToSet.seenBy, undefined);
});

test('nonparticipants cannot mark delivery', async () => {
  const { handlers, writes, events } = await harness(false);
  await handlers.message_delivered({ conversationId, messageIds: [messageId] });
  assert.equal(writes.length, 0);
  assert.equal(events.length, 0);
});

test('reconnect offers pending messages without assuming delivery', async () => {
  const { handlers, events, writes } = await harness();
  await handlers.delivery_sync();
  assert.equal(writes.length, 0);
  assert.equal(events[0].event, 'delivery_pending');
  assert.equal(events[0].data[0].id, messageId);
});

test('seen receipt also persists delivery', async () => {
  const { handlers, writes, events } = await harness();
  await handlers.mark_seen({ conversationId, messageIds: [messageId] });
  assert.equal(writes[0].filter.conversationId, conversationId);
  assert.equal(writes[0].update.$addToSet.seenBy, recipientId);
  assert.equal(writes[0].update.$addToSet.deliveredTo, recipientId);
  assert.ok(events.some(e => e.event === 'messages_seen'));
});
