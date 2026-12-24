'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createTickServer } = require('../server');

test('buffers split NDJSON ticks, ignores blank/invalid lines, and calls XADD with flat fields', async () => {
    const calls = [];
    const fakeRedis = {
        xadd: async (...args) => {
            calls.push(args);
            return '1-0';
        },
    };

    const tickServer = createTickServer(fakeRedis);
    const fakeSocket = new EventEmitter();
    tickServer.emit('connection', fakeSocket);

    // Split a valid tick across two chunks, mix in blank lines, bad JSON, and a malformed object.
    fakeSocket.emit('data', Buffer.from('{"symbol":"AAPL","pr'));
    fakeSocket.emit(
        'data',
        Buffer.from(
            'ice":189.42,"volume":1200,"ts":1735000000000}\n' +
            '\n' +
            'not-json\n' +
            '{"symbol":"NVDA","price":"bad","volume":10,"ts":1}\n' +
            '{"symbol":"MSFT","price":425.1,"volume":500,"ts":1735000000100}\n'
        )
    );

    // Wait a tick for async xadd promises to settle cleanly.
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0], [
        'market:ticks',
        'MAXLEN', '~', '50000',
        '*',
        'symbol', 'AAPL',
        'price', '189.42',
        'volume', '1200',
        'ts', '1735000000000',
    ]);
    assert.deepEqual(calls[1], [
        'market:ticks',
        'MAXLEN', '~', '50000',
        '*',
        'symbol', 'MSFT',
        'price', '425.1',
        'volume', '500',
        'ts', '1735000000100',
    ]);
});
