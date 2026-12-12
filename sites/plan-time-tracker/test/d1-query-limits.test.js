import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

test('real SQLite rejects a six-term compound SELECT under the D1 test limit', () => {
  const database = new DatabaseSync(':memory:', { limits: { compoundSelect: 5 } });
  try {
    const query = count => database.prepare(Array(count).fill('SELECT 1 AS value').join(' UNION ALL '));
    assert.equal(query(5).all().length, 5);
    assert.throws(() => query(6), /too many terms in compound SELECT/);
  } finally {
    database.close();
  }
});
