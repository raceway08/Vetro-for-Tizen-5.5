'use strict';
const assert = require('assert').strict;
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const platform = fs.readFileSync(path.join(root, 'service', 'platform.js'), 'utf8');
const builder = require('../build.cjs');
new Function(platform);

assert.match(platform, /require\('\.\/tiz0wn-queue\.js'\)/);
assert.match(platform, /tiz0wnQueue\.verify\(8000\)/);
assert.match(platform, /tiz0wnQueue\.execute\(cmd/);
assert.match(platform, /ROOT_BACKEND === 'tiz0wn'/);
assert.doesNotMatch(platform, /createManualRootBootstrap|manualRootRuntime|install-supervisor|boot-supervisor/);
assert.doesNotMatch(platform, /VETRO_TIZ0WN_BRIDGE_BEGIN|boot\.vetro-backup/);

const packaged = builder.collectIntegration().map(function (file) { return decodeURIComponent(file.uri); });
assert.ok(packaged.includes('service/tiz0wn-queue.js'));
assert.ok(packaged.includes('service/root-agent.js'));
assert.ok(!packaged.includes('service/root-agent-node.js'));
assert.ok(!packaged.includes('service/root-agent-worker.js'));
assert.ok(!packaged.includes('service/tiz0wn-boot-supervisor.sh'));
assert.ok(!packaged.includes('service/tiz0wn-install-supervisor.sh'));
console.log('PASS Vetro uses the already-running Tiz0wn queue without bundling another agent or boot installer');
