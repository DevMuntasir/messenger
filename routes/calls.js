const express = require('express');
const mongoose = require('mongoose');
const {
  RtcTokenBuilder,
  RtcRole
} = require('agora-token');
const Call = require('../models/Call');
const Conversation = require('../models/Conversation');
const User = require('../models/User');
const auth = require('../middleware/auth');
const admin = require('../config/firebase');
const router = express.Router();
router.use(auth);
const active = ['ringing', 'accepted'];
const publicUser = u => ({
  id: String(u._id),
  name: u.name,
  initials: u.initials,
  g: u.g,
  avatarUrl: u.avatarUrl
});
async function serialize(call) {
  const users = await User.find({
    _id: {
      $in: call.participants
    }
  });
  return {
    id: String(call._id),
    conversationId: String(call.conversationId),
    callerId: String(call.callerId),
    calleeId: String(call.calleeId),
    callerDevice: call.callerDevice,
    calleeDevice: call.calleeDevice,
    kind: call.kind,
    status: call.status,
    createdAt: call.createdAt,
    updatedAt: call.updatedAt,
    acceptedAt: call.acceptedAt,
    endedAt: call.endedAt,
    expiresAt: call.expiresAt,
    people: users.map(publicUser)
  };
}
async function broadcast(io, call) {
  const data = await serialize(call);
  io.to(call.participants.map(id => `user:${id}`)).emit('call_updated', data);
  if (call.status !== 'ringing') {
    User.find({
      _id: {
        $in: call.participants
      },
      pushToken: {
        $nin: [null, '']
      }
    }).then(users => Promise.all(users.map(u => admin.messaging().send({
      token: u.pushToken,
      data: {
        type: 'call_state',
        callId: data.id,
        status: call.status
      },
      android: {
        priority: 'high',
        ttl: 45000
      }
    }).catch(e => console.error('Call state push:', e.message))))).catch(e => console.error('Call state push:', e.message));
  }
  return data;
}
async function expire(io) {
  const stale = await Call.find({
    $or: [{
      status: {
        $in: active
      },
      expiresAt: {
        $lte: new Date()
      }
    }, {
      status: 'accepted',
      callerSeenAt: {
        $lt: new Date(Date.now() - 120000)
      }
    }, {
      status: 'accepted',
      calleeSeenAt: {
        $lt: new Date(Date.now() - 120000)
      }
    }]
  });
  for (const c of stale) {
    const updated = await Call.findOneAndUpdate({
      _id: c._id,
      status: c.status,
      updatedAt: c.updatedAt
    }, {
      $set: {
        status: c.status === 'ringing' ? 'missed' : 'ended',
        endedAt: new Date(),
        activeParticipants: []
      }
    }, {
      new: true
    });
    if (updated) await broadcast(io, updated);
  }
}
router.use(async (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  try {
    await expire(req.app.get('io'));
    next();
  } catch (e) {
    next(e);
  }
});
router.get('/', async (req, res, next) => {
  try {
    const calls = await Call.find({
      participants: req.user._id
    }).sort({
      createdAt: -1
    }).limit(100);
    res.json(await Promise.all(calls.map(serialize)));
  } catch (e) {
    next(e);
  }
});
router.get('/active', async (req, res, next) => {
  try {
    const c = await Call.findOne({
      activeParticipants: req.user._id
    });
    res.json(c ? await serialize(c) : null);
  } catch (e) {
    next(e);
  }
});
router.post('/', async (req, res, next) => {
  try {
    if (!process.env.AGORA_APP_ID || !process.env.AGORA_APP_CERTIFICATE) return res.status(503).json({
      error: 'Calling is not configured on the server yet'
    });
    if (!mongoose.isValidObjectId(req.body.conversationId) || !['audio', 'video'].includes(req.body.kind)) return res.status(400).json({
      error: 'Invalid conversation or call type'
    });
    const conv = await Conversation.findOne({
      _id: req.body.conversationId,
      participants: req.user._id
    });
    if (!conv || conv.isGroup || conv.participants.length !== 2) return res.status(400).json({
      error: 'Select a one-to-one conversation to call'
    });
    const calleeId = conv.participants.find(p => String(p) !== String(req.user._id));
    const device = req.get('X-Call-Device');
    if (!device || device.length > 128) return res.status(400).json({
      error: 'Missing call device identifier'
    });
    const c = await Call.create({
      callerDevice: device,
      conversationId: conv._id,
      callerId: req.user._id,
      calleeId,
      participants: conv.participants,
      activeParticipants: conv.participants,
      kind: req.body.kind,
      expiresAt: new Date(Date.now() + 45000)
    });
    const data = await broadcast(req.app.get('io'), c);
    res.status(201).json(data);
    User.findById(calleeId).then(u => {
      if (!u?.pushToken) return;
      return admin.messaging().send({
        token: u.pushToken,
        data: {
          type: 'incoming_call',
          callId: data.id,
          conversationId: data.conversationId,
          senderName: req.user.name,
          kind: c.kind,
          expiresAt: c.expiresAt.toISOString()
        },
        android: {
          priority: 'high',
          ttl: 45000
        }
      });
    }).catch(e => console.error('Call push failed:', e.message));
  } catch (e) {
    if (e.code === 11000) return res.status(409).json({
      error: 'You or this person are already in a call'
    });
    next(e);
  }
});
router.param('id', (req, res, next, id) => mongoose.isValidObjectId(id) ? next() : res.status(400).json({
  error: 'Invalid call ID'
}));
router.post('/:id/:action', async (req, res, next) => {
  try {
    const c = await Call.findOne({
      _id: req.params.id,
      participants: req.user._id
    });
    if (!c) return res.status(404).json({
      error: 'Call not found'
    });
    const caller = String(c.callerId) === String(req.user._id);
    const action = req.params.action;
    const device = req.get('X-Call-Device');
    const owner = caller ? c.callerDevice : c.calleeDevice;
    if (action === 'accept' && (!device || device.length > 128) || owner && owner !== device) return res.status(409).json({
      error: 'This call is being handled on another device'
    });
    if (action === 'token') {
      if (c.status !== 'accepted') return res.status(409).json({
        error: 'Call is not connected'
      });
      const appId = process.env.AGORA_APP_ID,
        certificate = process.env.AGORA_APP_CERTIFICATE;
      if (!appId || !certificate) return res.status(503).json({
        error: 'Calling is not configured'
      });
      const uid = caller ? 1 : 2;
      const channel = `call_${c._id}`;
      const token = RtcTokenBuilder.buildTokenWithUid(appId, certificate, channel, uid, RtcRole.PUBLISHER, 600, 600);
      return res.json({
        appId,
        channel,
        uid,
        token
      });
    }
    let status;
    if (action === 'accept' && !caller && c.status === 'ringing') status = 'accepted';
    if (action === 'reject' && !caller && c.status === 'ringing') status = 'rejected';
    if (action === 'end' && active.includes(c.status)) status = c.status === 'ringing' ? caller ? 'cancelled' : 'rejected' : 'ended';
    if (!status) return res.status(409).json({
      error: 'This call has already changed'
    });
    const update = status === 'accepted' ? {
      status,
      calleeDevice: device,
      callerSeenAt: new Date(),
      calleeSeenAt: new Date(),
      acceptedAt: new Date(),
      expiresAt: new Date(Date.now() + 120000)
    } : {
      status,
      endedAt: new Date(),
      activeParticipants: []
    };
    const updated = await Call.findOneAndUpdate({
      _id: c._id,
      status: c.status
    }, {
      $set: update
    }, {
      new: true
    });
    if (!updated) return res.status(409).json({
      error: 'This call has already changed'
    });
    res.json(await broadcast(req.app.get('io'), updated));
  } catch (e) {
    next(e);
  }
});
router.post('/:id/heartbeat/keep', async (req, res, next) => {
  try {
    const c = await Call.findOne({
      _id: req.params.id,
      participants: req.user._id,
      status: 'accepted'
    });
    if (!c) return res.status(409).json({
      error: 'Call ended'
    });
    const caller = String(c.callerId) === String(req.user._id);
    if (req.get('X-Call-Device') !== (caller ? c.callerDevice : c.calleeDevice)) return res.status(403).json({
      error: 'Another device owns this call'
    });
    await Call.updateOne({
      _id: c._id,
      status: 'accepted'
    }, {
      $set: {
        [caller ? 'callerSeenAt' : 'calleeSeenAt']: new Date(),
        expiresAt: new Date(Date.now() + 120000)
      }
    });
    res.json({
      ok: true
    });
  } catch (e) {
    next(e);
  }
});
router.use((err, req, res, next) => {
  console.error('Call API:', err.message);
  if (res.headersSent) return next(err);
  res.status(500).json({
    error: 'Calling is temporarily unavailable. Please try again.'
  });
});
function startCallExpiry(io) {
  const timer = setInterval(() => expire(io).catch(e => console.error('Call expiry:', e.message)), 5000);
  timer.unref();
}
module.exports = {
  router,
  startCallExpiry
};
