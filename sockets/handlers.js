const mongoose = require('mongoose');
const admin = require('../config/firebase');
const User = require('../models/User');
const Conversation = require('../models/Conversation');
const Message = require('../models/Message');
const { sendMessagePush } = require('../utils/push');

function formatTime(date) {
  if (!date) return '';
  const now = new Date();
  const d = new Date(date);
  const diffDays = Math.floor((now - d) / (1000 * 60 * 60 * 24));
  if (diffDays === 0) return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (diffDays === 1) return 'Yesterday';
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  if (diffDays < 7) return days[d.getDay()];
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function setupSocketHandlers(io) {
  // Auth middleware — verify Firebase token on every socket connection
  io.use(async (socket, next) => {
    const token = socket.handshake.auth?.token;
    if (!token) return next(new Error('Authentication required'));
    try {
      const decoded = await admin.auth().verifyIdToken(token);
      let user = await User.findOne({ firebaseUid: decoded.uid });

      // Auto-create user if doesn't exist
      if (!user) {
        try {
          const firebaseUser = await admin.auth().getUser(decoded.uid);
          user = await User.create({
            firebaseUid: decoded.uid,
            email: firebaseUser.email,
            name: firebaseUser.displayName || 'User',
            handle: firebaseUser.email.split('@')[0].toLowerCase() + Math.random().toString(36).slice(2, 5),
            initials: (firebaseUser.displayName || 'U')
              .split(' ')
              .map(w => w[0])
              .join('')
              .toUpperCase()
              .slice(0, 3),
            photoURL: firebaseUser.photoURL,
          });
        } catch (err) {
          console.error('Failed to create user:', err);
          return next(new Error('Failed to create user: ' + err.message));
        }
      }

      socket.user = user;
      next();
    } catch (err) {
      console.error('Token verification failed:', err);
      next(new Error('Invalid token: ' + err.message));
    }
  });

  io.on('connection', async (socket) => {
    const user = socket.user;
    console.log(`User ${user._id} connected via socket ${socket.id}`);

    // User rooms deliver messages even while the recipient is outside the chat.
    socket.join(`user:${user._id}`);
    socket.on('delivery_sync', async () => {
      try {
        const conversations = await Conversation.find({ participants: user._id }).select('_id');
        const pending = await Message.find({
          conversationId: { $in: conversations.map(c => c._id) },
          senderId: { $ne: user._id }, deliveredTo: { $ne: user._id }, deleted: false,
        }).select('_id conversationId').limit(500);
        socket.emit('delivery_pending', pending.map(m => ({ id: m._id.toString(), conversationId: m.conversationId.toString() })));
      } catch (err) { console.error('Delivery sync error:', err); }
    });
    socket.on('message_delivered', async ({ conversationId, messageIds } = {}, acknowledge) => {
      try {
        if (!mongoose.isValidObjectId(conversationId) || !Array.isArray(messageIds)) return;
        const conv = await Conversation.findOne({ _id: conversationId, participants: user._id });
        if (!conv) return;
        const ids = messageIds.filter(id => mongoose.isValidObjectId(id)).slice(0, 500);
        const messages = await Message.find({ _id: { $in: ids }, conversationId, senderId: { $ne: user._id } }).select('_id');
        const deliveredIds = messages.map(m => m._id.toString());
        await Message.updateMany({ _id: { $in: deliveredIds } }, { $addToSet: { deliveredTo: user._id } });
        for (const participant of conv.participants) io.to(`user:${participant}`).emit('messages_delivered', {
          conversationId, messageIds: deliveredIds, deliveredTo: user._id.toString(),
        });
        if (typeof acknowledge === 'function') acknowledge({ ok: true });
      } catch (err) {
        console.error('Delivery receipt error:', err);
        if (typeof acknowledge === 'function') acknowledge({ ok: false });
      }
    });

    // Mark user online
    try {
      await User.findByIdAndUpdate(user._id, { online: true });
      socket.broadcast.emit('presence_update', {
        userId: user._id.toString(),
        online: true,
        lastSeen: new Date().toISOString(),
      });
    } catch (err) {
      console.error('Error marking user online:', err);
    }

    // Global error handler
    socket.on('error', (err) => {
      console.error('Socket error:', err);
    });

    // Join rooms for all conversations
    socket.on('join_conversations', async ({ conversationIds }) => {
      if (!Array.isArray(conversationIds)) return;
      for (const id of conversationIds) {
        const conv = await Conversation.findOne({ _id: id, participants: user._id });
        if (conv) socket.join(id);
      }
    });

    socket.on('leave_conversation', ({ conversationId }) => {
      socket.leave(conversationId);
    });

    // Send message
    socket.on('send_message', async ({ conversationId, kind, text, imageUrl, voiceUrl, voiceDuration, replyTo, clientMessageId }) => {
      try {
        const conv = await Conversation.findOne({ _id: conversationId, participants: user._id });
        if (!conv) {
          return socket.emit('error', {
            event: 'send_message',
            clientMessageId,
            message: 'Conversation not found or access denied',
            code: 'CONV_NOT_FOUND'
          });
        }

        // Only accept replyTo if it points at a real message in this conversation
        let replyToId = null;
        if (replyTo && mongoose.isValidObjectId(replyTo)) {
          const ref = await Message.findOne({ _id: replyTo, conversationId }).select('_id');
          if (ref) replyToId = ref._id;
        }

        const msg = await Message.create({
          clientMessageId: typeof clientMessageId === 'string' ? clientMessageId : null,
          conversationId,
          senderId: user._id,
          kind,
          text: text || null,
          imageUrl: imageUrl || null,
          voiceUrl: voiceUrl || null,
          voiceDuration: voiceDuration || null,
          replyTo: replyToId,
          seenBy: [user._id],
        });

        const previewText = kind === 'image' ? '📷 Photo' : kind === 'video' ? '🎥 Video' : kind === 'voice' ? '🎤 Voice message' : text;

        // Increment unread for other participants, update lastMessage
        const updates = { updatedAt: msg.createdAt, 'lastMessage.text': previewText, 'lastMessage.kind': kind, 'lastMessage.senderId': user._id, 'lastMessage.sentAt': msg.createdAt };
        const bulkOps = conv.participants
          .filter(p => p.toString() !== user._id.toString())
          .map(p => ({
            updateOne: {
              filter: { _id: conversationId, 'unreadCounts.userId': p },
              update: { $inc: { 'unreadCounts.$.count': 1 }, ...updates },
            },
          }));
        if (bulkOps.length) await Conversation.bulkWrite(bulkOps);
        await Conversation.findByIdAndUpdate(conversationId, updates);

        await msg.populate([
          { path: 'senderId', select: 'name handle initials g avatarUrl online' },
          { path: 'replyTo', select: 'kind text senderId' },
        ]);
        const msgData = { ...msg.toClientJSON(user._id), clientMessageId };

        // Fetch updated conversation for unread counts
        const updatedConv = await Conversation.findById(conversationId);

        io.to([conversationId, ...conv.participants.map(p => `user:${p}`)]).emit('message_received', {
          message: msgData,
          conversation: {
            id: conversationId,
            lastMessage: updatedConv.lastMessage,
            unreadCounts: updatedConv.unreadCounts,
          },
        });

        // Fire-and-forget FCM push to the other participants. Socket delivery
        // only reaches foregrounded apps; backgrounded/killed apps rely on this
        // to show the notification + chat head. Foregrounded apps ignore the
        // data-only message, so sending to everyone causes no duplicates.
        sendMessagePush({
          recipientIds: conv.participants.filter(p => p.toString() !== user._id.toString()),
          sender: user,
          conversationId,
          previewText,
          unreadCounts: updatedConv.unreadCounts,
        }).catch(err => console.error('Push error:', err));
      } catch (err) {
        console.error('Send message error:', err);
        socket.emit('error', {
          event: 'send_message',
            clientMessageId,
          message: err.message,
          code: 'SEND_MESSAGE_FAILED'
        });
      }
    });

    // Typing indicators
    socket.on('typing_start', ({ conversationId }) => {
      socket.to(conversationId).emit('typing', {
        conversationId,
        userId: user._id.toString(),
        userName: user.name,
        isTyping: true,
      });
    });

    socket.on('typing_stop', ({ conversationId }) => {
      socket.to(conversationId).emit('typing', {
        conversationId,
        userId: user._id.toString(),
        userName: user.name,
        isTyping: false,
      });
    });

    // Mark messages seen
    socket.on('mark_seen', async ({ conversationId, messageIds }) => {
      try {
        const conv = await Conversation.findOne({ _id: conversationId, participants: user._id });
        if (!conv || !Array.isArray(messageIds)) return;
        await Message.updateMany(
          { conversationId, _id: { $in: messageIds }, seenBy: { $ne: user._id } },
          { $addToSet: { seenBy: user._id, deliveredTo: user._id } }
        );
        await Conversation.updateOne(
          { _id: conversationId, 'unreadCounts.userId': user._id },
          { $set: { 'unreadCounts.$.count': 0 } }
        );
        io.to(conv.participants.map(p => `user:${p}`)).emit('messages_seen', {
          conversationId,
          seenBy: user._id.toString(),
          messageIds,
        });
      } catch (err) {
        console.error('Mark seen error:', err);
        socket.emit('error', {
          event: 'mark_seen',
          message: err.message,
          code: 'MARK_SEEN_FAILED'
        });
      }
    });

    // Disconnect
    socket.on('disconnect', async () => {
      const lastSeen = new Date();
      await User.findByIdAndUpdate(user._id, { online: false, lastSeen });
      socket.broadcast.emit('presence_update', {
        userId: user._id.toString(),
        online: false,
        lastSeen: lastSeen.toISOString(),
      });
    });
  });
}

module.exports = setupSocketHandlers;
