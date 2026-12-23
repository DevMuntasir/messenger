const mongoose = require('mongoose');
const schema = new mongoose.Schema({
  conversationId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Conversation',
    required: true
  },
  callerId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  calleeId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  participants: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  }],
  // A unique multikey index reserves both participants until the call ends.
  activeParticipants: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  }],
  callerDevice: {
    type: String,
    required: true
  },
  calleeDevice: String,
  callerSeenAt: Date,
  calleeSeenAt: Date,
  kind: {
    type: String,
    enum: ['audio', 'video'],
    required: true
  },
  status: {
    type: String,
    enum: ['ringing', 'accepted', 'ended', 'rejected', 'cancelled', 'missed'],
    default: 'ringing'
  },
  expiresAt: Date,
  acceptedAt: Date,
  endedAt: Date
}, {
  timestamps: true
});
schema.index({
  activeParticipants: 1
}, {
  unique: true,
  partialFilterExpression: {
    'activeParticipants.0': {
      $exists: true
    }
  }
});
schema.index({
  participants: 1,
  createdAt: -1
});
module.exports = mongoose.model('Call', schema);
