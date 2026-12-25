'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { validateRule } = require('../engine/rules');

const fixturesPath = path.join(__dirname, '..', 'fixtures', 'rules.json');
const { cases } = JSON.parse(fs.readFileSync(fixturesPath, 'utf8'));

test('shared rule contract fixtures match Node validator', () => {
    assert.ok(cases.length >= 24);
    for (const c of cases) {
        const result = validateRule(c.rule);
        assert.equal(
            result.ok,
            c.expected,
            `Fixture "${c.name}" expected ok=${c.expected}, got ok=${result.ok} errors=${JSON.stringify(result.errors)}`
        );
    }
});
