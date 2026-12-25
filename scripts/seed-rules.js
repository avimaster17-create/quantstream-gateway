'use strict';

const Redis = require('ioredis');
const { validateRule } = require('../engine/rules');

const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';
const RULES_HASH_KEY = 'rules';

const EXAMPLE_RULES = [
    {
        id: 'tech-vol-spike',
        name: 'Tech volume spike with price drop',
        symbols: ['AAPL', 'NVDA', 'MSFT', 'TSLA'],
        cooldown_ms: 5000,
        when: {
            all: [
                { field: 'volume_change_pct', op: '>', value: 300 },
                { field: 'price_change_pct', op: '<', value: 0 },
            ],
        },
    },
    {
        id: 'nvda-big-move',
        name: 'NVDA big move or surge volume',
        symbols: ['NVDA'],
        cooldown_ms: 10000,
        when: {
            any: [
                { field: 'price_change_pct', op: '<=', value: -1 },
                { field: 'price_change_pct', op: '>=', value: 1 },
                { field: 'volume', op: '>', value: 10000 },
            ],
        },
    },
];

async function main() {
    const redis = new Redis(REDIS_URL);

    try {
        for (const rule of EXAMPLE_RULES) {
            const check = validateRule(rule);
            if (!check.ok) {
                throw new Error(`Rule "${rule.id}" failed validation: ${check.errors.join('; ')}`);
            }
            await redis.hset(RULES_HASH_KEY, rule.id, JSON.stringify(rule));
            console.log(`Seeded rule "${rule.id}" (${rule.name})`);
        }
    } finally {
        await redis.quit();
    }
}

main().catch((err) => {
    console.error('Failed to seed rules:', err.message);
    process.exit(1);
});
