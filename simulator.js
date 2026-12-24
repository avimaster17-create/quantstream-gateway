'use strict';

const net = require('net');

const TICK_PORT = Number(process.env.TICK_PORT) || 8081;
const RECONNECT_DELAY_MS = 1000;
const TICK_INTERVAL_MS = 100;

const prices = {
    AAPL: 189.42,
    NVDA: 135.50,
    MSFT: 425.10,
    TSLA: 248.80,
};
const symbols = Object.keys(prices);
let symbolIndex = 0;

function nextTick() {
    const symbol = symbols[symbolIndex % symbols.length];
    symbolIndex += 1;

    // Random walk moves from the previous price so ticks look like a real market feed.
    const pctStep = (Math.random() - 0.5) * 0.004;
    prices[symbol] = Math.max(1, Number((prices[symbol] * (1 + pctStep)).toFixed(2)));

    const isSpike = Math.random() < 0.05;
    const baseVolume = 100 + Math.floor(Math.random() * 1900);
    const volume = isSpike ? baseVolume * (5 + Math.floor(Math.random() * 11)) : baseVolume;

    return {
        symbol,
        price: prices[symbol],
        volume,
        ts: Date.now(),
    };
}

function connect() {
    const socket = net.createConnection({ port: TICK_PORT, host: 'localhost' });
    let timer = null;
    let reconnecting = false;

    const scheduleReconnect = () => {
        if (reconnecting) return;
        reconnecting = true;
        if (timer) {
            clearInterval(timer);
            timer = null;
        }
        console.log(`Reconnecting to tick server on port ${TICK_PORT} in ${RECONNECT_DELAY_MS}ms...`);
        setTimeout(connect, RECONNECT_DELAY_MS);
    };

    socket.on('connect', () => {
        console.log(`Simulator connected to tick server on port ${TICK_PORT}`);
        timer = setInterval(() => {
            const tick = nextTick();
            socket.write(JSON.stringify(tick) + '\n');
        }, TICK_INTERVAL_MS);
    });

    // 'error' fires before 'close' on connection failures; handle both without crashing.
    socket.on('error', (err) => {
        console.log('Simulator socket error:', err.code || err.message);
    });

    socket.on('close', () => {
        scheduleReconnect();
    });
}

connect();
