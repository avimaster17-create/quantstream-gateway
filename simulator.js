'use strict';

const net = require('net');

const TICK_HOST = process.env.TICK_HOST || 'localhost';
const TICK_PORT = Number(process.env.TICK_PORT) || 8081;
const RECONNECT_DELAY_MS = 1000;
const TICK_INTERVAL_MS = 100;
const SPIKE_INTERVAL_MS = 10000;
const SPIKE_MODE = process.argv.includes('--spike');

const prices = {
    AAPL: 189.42,
    NVDA: 135.50,
    MSFT: 425.10,
    TSLA: 248.80,
};
const recentVolumes = {
    AAPL: [],
    NVDA: [],
    MSFT: [],
    TSLA: [],
};
const symbols = Object.keys(prices);
let symbolIndex = 0;
let lastSpikeAt = Date.now();

function nextTick(now = Date.now()) {
    const symbol = symbols[symbolIndex % symbols.length];
    symbolIndex += 1;

    const history = recentVolumes[symbol];
    const shouldForceSpike = SPIKE_MODE && history.length > 0 && now - lastSpikeAt >= SPIKE_INTERVAL_MS;

    let volume;
    if (shouldForceSpike) {
        lastSpikeAt = now;
        const avg = history.reduce((sum, v) => sum + v, 0) / history.length;
        // Force a 5x volume jump with a price dip so the demo reliably triggers tech-vol-spike.
        prices[symbol] = Math.max(1, Number((prices[symbol] * 0.985).toFixed(2)));
        volume = Math.round(avg * 5);
        console.log(`[spike] ${symbol} dipped to ${prices[symbol]} on 5x volume (${volume})`);
    } else {
        // Random walk moves from the previous price so ticks look like a real market feed.
        const pctStep = (Math.random() - 0.5) * 0.004;
        prices[symbol] = Math.max(1, Number((prices[symbol] * (1 + pctStep)).toFixed(2)));

        const isSpike = Math.random() < 0.05;
        const baseVolume = 100 + Math.floor(Math.random() * 1900);
        volume = isSpike ? baseVolume * (5 + Math.floor(Math.random() * 11)) : baseVolume;
    }

    history.push(volume);
    if (history.length > 20) history.shift();

    return {
        symbol,
        price: prices[symbol],
        volume,
        ts: now,
    };
}

function connect() {
    const socket = net.createConnection({ port: TICK_PORT, host: TICK_HOST });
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
