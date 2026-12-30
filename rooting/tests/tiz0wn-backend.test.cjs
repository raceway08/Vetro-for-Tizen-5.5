'use strict';
const assert = require('assert').strict;
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const platform = fs.readFileSync(path.join(root, 'service', 'platform.js'), 'utf8');
const queue = fs.readFileSync(path.join(root, 'service', 'tiz0wn-queue.js'), 'utf8');
const docs = fs.readFileSync(path.join(root, 'tiz0wn', 'README.md'), 'utf8');
new Function(platform);
new Function(queue);

assert.match(platform, /VETRO_ROOT_BACKEND === 'sdb-archive' \? 'sdb-archive' : 'tiz0wn'/);
assert.match(platform, /backend: ROOT_BACKEND/);
assert.match(platform, /startTunnel\(function \(\) \{\s*if \(!state\.running\) return;\s*probeTiz0wnQueue\(\);/);
assert.match(platform, /notifyAgent\(agentConnected\)/);
assert.match(queue, /cmd/);
assert.match(queue, /cmd\/out/);
assert.match(queue, /name \+ '\.done'/);
assert.match(queue, /uid=0/);
assert.match(queue, /bridge-output-unreadable/);
assert.match(queue, /<<<TIZ0WN/);
assert.doesNotMatch(platform + queue, /httpd\.js|9090/);
assert.match(docs, /already-installed and\s+already-running/);
assert.match(docs, /does not carry the bridge's agent/);
assert.match(docs, /unauthenticated HTTP server/);

const packaged = require('../build.cjs').collectIntegration()
    .map(file => decodeURIComponent(file.uri));
assert.ok(packaged.includes('service/tiz0wn-queue.js'));
assert.ok(!packaged.includes('service/tiz0wn-boot-supervisor.sh'));
assert.ok(!packaged.includes('service/tiz0wn-install-supervisor.sh'));
console.log('PASS Tiz0wn bridge queue integration and package contents');
