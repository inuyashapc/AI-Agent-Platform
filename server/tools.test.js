import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTool } from './tools.js';

test('calculator tính đúng', async () => {
  assert.deepEqual(await runTool('calculator', { expression: '(2+3)*4/5' }), { content: '4' });
});

test('calculator chặn code tùy ý', async () => {
  const r = await runTool('calculator', { expression: 'process.exit(1)' });
  assert.equal(r.is_error, true);
});

test('get_time báo lỗi múi giờ sai', async () => {
  assert.equal((await runTool('get_time', { timezone: 'Not/AZone' })).is_error, true);
});

test('tool không được bật thì không chạy', async () => {
  const r = await runTool('calculator', { expression: '1+1' }, ['get_time']);
  assert.equal(r.is_error, true);
});
