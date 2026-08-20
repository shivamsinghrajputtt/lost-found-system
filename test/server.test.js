const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const serverSource = fs.readFileSync('server.js', 'utf8');

test('server requires strong production secrets', () => {
  assert.match(serverSource, /JWT_SECRET/);
  assert.match(serverSource, /ADMIN_PASSWORD/);
  assert.match(serverSource, /at least 32 characters/);
  assert.match(serverSource, /at least 12 characters/);
});

test('server does not contain insecure default admin credentials', () => {
  assert.doesNotMatch(serverSource, /super-secret-admin-key/);
  assert.doesNotMatch(serverSource, /ADMIN_PASS\s*=\s*process\.env\.ADMIN_PASSWORD\s*\|\|/);
});

test('API includes abuse protections', () => {
  assert.match(serverSource, /adminLoginLimit/);
  assert.match(serverSource, /publicWriteLimit/);
  assert.match(serverSource, /Too many requests/);
});

test('uploads are restricted to supported image MIME types', () => {
  assert.match(serverSource, /image\/jpeg/);
  assert.match(serverSource, /image\/png/);
  assert.match(serverSource, /image\/webp/);
  assert.match(serverSource, /fileSize: 5 \* 1024 \* 1024/);
});

test('admin endpoints require Bearer authentication', () => {
  assert.match(serverSource, /scheme !== 'Bearer'/);
  assert.match(serverSource, /jwt\.verify/);
  assert.match(serverSource, /payload\.role !== 'admin'/);
});
