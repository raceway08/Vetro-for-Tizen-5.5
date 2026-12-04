'use strict';
const assert = require('assert').strict;
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const platformPath = path.join(root, 'service', 'platform.js');
const supervisorPath = path.join(root, 'service', 'tiz0wn-boot-supervisor.sh');
const installerPath = path.join(root, 'service', 'tiz0wn-install-supervisor.sh');
const platform = fs.readFileSync(platformPath, 'utf8');
const supervisor = fs.readFileSync(supervisorPath, 'utf8');
const installer = fs.readFileSync(installerPath, 'utf8');

new Function(platform);

assert.match(platform, /VETRO_ROOT_BACKEND === 'sdb-archive' \? 'sdb-archive' : 'tiz0wn'/);
assert.match(platform, /backend: ROOT_BACKEND/);
assert.match(platform, /ROOT_BACKEND === 'tiz0wn'/);
assert.match(platform, /state: 'waiting-for-supervisor'/);
assert.match(platform, /supervisorPath: supervisorPath/);
assert.match(platform, /installPath: installPath/);
assert.match(platform, /service\.uid/);
assert.match(platform, /service\.smack/);
assert.match(platform, /active\.pids/);
assert.match(platform, /function relaunch\(\) \{\n    if \(ROOT_BACKEND === 'tiz0wn'/);
assert.match(platform, /function relaunch\\(\\) \\{\\n    if \\(ROOT_BACKEND === 'tiz0wn'/);

assert.match(supervisor, /directory_owned\s*\(/);
assert.match(supervisor, /regular_owned\s*\(/);
assert.match(supervisor, /service_is_current\s*\(/);
assert.match(supervisor, /proc_smack/);
assert.match(supervisor, /mkdir "\$request\/supervisor\.lock"/);
assert.match(supervisor, /setsid \/bin\/sh -c "\$start_source"/);
assert.match(agent, /net\.connect\(port, '127\.0\.0\.1'\)/);
assert.match(agent, /net\\.connect\\(port, '127\\.0\\.0\\.1'\\)/);
assert.doesNotMatch(supervisor, /\/dev\/mmcblk|dd\s+if=|of=\/dev\//);

assert.match(installer, /boot\.vetro-backup/);
assert.match(installer, /VETRO_TIZ0WN_BRIDGE_BEGIN/);
assert.match(installer, /setsid \/bin\/sh -c/);
assert.match(installer, /service SMACK label does not match/);
assert.doesNotMatch(installer, /\/dev\/mmcblk|dd\s+if=|of=\/dev\//);

const packaged = require('../build.cjs').collectIntegration()
    .map(function (file) { return decodeURIComponent(file.uri); });
assert.ok(packaged.includes('service/tiz0wn-boot-supervisor.sh'));
assert.ok(packaged.includes('service/tiz0wn-install-supervisor.sh'));

console.log('PASS Tiz0wn backend selection, identity-gated supervisor and WGT packaging');
