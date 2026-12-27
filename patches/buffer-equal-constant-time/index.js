'use strict';
// Compatible replacement for buffer-equal-constant-time@1.0.1.
// Upstream accesses SlowBuffer.prototype.equal at require time, which throws on Node 25+
// because SlowBuffer was removed. This keeps the same API while guarding SlowBuffer.

var Buffer = require('buffer').Buffer;
var SlowBuffer = require('buffer').SlowBuffer;

module.exports = bufferEq;

function bufferEq(a, b) {
  if (!Buffer.isBuffer(a) || !Buffer.isBuffer(b)) {
    return false;
  }
  if (a.length !== b.length) {
    return false;
  }
  var c = 0;
  for (var i = 0; i < a.length; i++) {
    c |= a[i] ^ b[i];
  }
  return c === 0;
}

var origBufEqual = Buffer.prototype.equal;
var origSlowBufEqual = SlowBuffer && SlowBuffer.prototype.equal;

bufferEq.install = function () {
  var equal = function equal(that) {
    return bufferEq(this, that);
  };
  Buffer.prototype.equal = equal;
  if (SlowBuffer) SlowBuffer.prototype.equal = equal;
};

bufferEq.restore = function () {
  Buffer.prototype.equal = origBufEqual;
  if (SlowBuffer) SlowBuffer.prototype.equal = origSlowBufEqual;
};
