'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { decodeFrame } = require('../frames');
const { broadcast } = require('../server');

test('broadcast delivers to healthy sockets and skips dead/throwing sockets', () => {
    const received = [];
    const deadSocket = {
        destroyed: true,
        writable: false,
        write: () => {
            throw new Error('must not write to dead socket');
        },
    };
    const throwingSocket = {
        destroyed: false,
        writable: true,
        write: () => {
            const err = new Error('broken pipe');
            err.code = 'EPIPE';
            throw err;
        },
    };
    const healthySocket = {
        destroyed: false,
        writable: true,
        write: (frame) => received.push(frame),
    };

    const sockets = new Set([deadSocket, throwingSocket, healthySocket]);
    broadcast('{"test":1}', sockets);

    assert.equal(sockets.size, 1);
    assert.equal(sockets.has(healthySocket), true);
    assert.equal(received.length, 1);
    assert.equal(decodeFrame(received[0]).payload.toString('utf8'), '{"test":1}');
});
