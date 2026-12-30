'use strict';
const assert = require('assert').strict;
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const platformPath = path.join(root, 'service', 'platform.js');
const queuePath = path.join(root, 'service', 'tiz0wn-queue.js');
const platformSource = fs.readFileSync(platformPath, 'utf8');
const queueSource = fs.readFileSync(queuePath, 'utf8');
const docs = fs.readFileSync(path.join(root, 'tiz0wn', 'README.md'), 'utf8');
const platform = require('../service/platform.js');
new Function(platformSource);
new Function(queueSource);

assert.equal(platform.backendForPlatformVersion('5.5'), 'tiz0wn');
assert.equal(platform.backendForPlatformVersion('5.5.0'), 'tiz0wn');
assert.equal(platform.backendForPlatformVersion('6.5'), 'sdb-archive');
assert.match(platformSource, /VETRO_ROOT_BACKEND === 'tiz0wn'/);
assert.match(platformSource, /function probeTiz0wnQueue\(\)/);
assert.match(platformSource, /tiz0wnQueue\.verify\(8000\)/);
assert.match(platformSource, /tiz0wnQueue\.execute\(cmd/);
assert.match(platformSource, /if \(ROOT_BACKEND === 'tiz0wn'\)/);
assert.match(platformSource, /notifyAgent\(agentConnected\)/);
assert.match(queueSource, /path\.join\(this\.root, 'cmd', 'in'\)/);
assert.match(queueSource, /path\.join\(this\.root, 'cmd', 'out'\)/);
assert.match(queueSource, /name \+ '\.done'/);
assert.match(queueSource, /uid\[1\] !== '0'/);
assert.match(queueSource, /bridge-output-unreadable/);
assert.match(queueSource, /<<<TIZ0WN/);
assert.doesNotMatch(platformSource + queueSource, /httpd\.js|9090/);
assert.match(docs, /already-installed and\s+already-running/);
assert.match(docs, /does not carry the bridge's agent/);
assert.match(docs, /unauthenticated HTTP server/);

const packaged = require('../build.cjs').collectIntegration()
    .map(function (file) { return decodeURIComponent(file.uri); });
assert.ok(packaged.includes('service/tiz0wn-queue.js'));
assert.ok(packaged.includes('service/root-agent.js'), 'upstream Vetro root backend remains available for other platforms');
assert.ok(!packaged.includes('service/root-agent-node.js'));
assert.ok(!packaged.includes('service/root-agent-worker.js'));
assert.ok(!packaged.includes('service/tiz0wn-boot-supervisor.sh'));
assert.ok(!packaged.includes('service/tiz0wn-install-supervisor.sh'));
console.log('PASS Tiz0wn backend selection, existing-agent queue protocol and Vetro package contents');
