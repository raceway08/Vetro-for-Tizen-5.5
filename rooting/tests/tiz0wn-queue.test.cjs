'use strict';
const assert = require('assert').strict;
const fs = require('fs');
const os = require('os');
const path = require('path');
const Tiz0wnQueue = require('../service/tiz0wn-queue.js').Tiz0wnQueue;
const parseOutput = require('../service/tiz0wn-queue.js').parseOutput;

function setup() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vetro-tiz0wn-'));
    fs.mkdirSync(path.join(root, 'cmd'));
    fs.mkdirSync(path.join(root, 'cmd', 'in'));
    fs.mkdirSync(path.join(root, 'cmd', 'out'));
    fs.writeFileSync(path.join(root, 'enable'), '');
    fs.writeFileSync(path.join(root, 'agent.pid'), '1234\n');
    return {root: root, queue: new Tiz0wnQueue({root: root, pollMs: 5})};
}
function worker(f, handler) {
    let seen = false;
    const timer = setInterval(() => {
        if (seen) return;
        const names = fs.readdirSync(path.join(f.root, 'cmd', 'in')).filter(n => /\.sh$/.test(n));
        if (!names.length) return;
        seen = true;
        const name = names[0].replace(/\.sh$/, '');
        const command = fs.readFileSync(path.join(f.root, 'cmd', 'in', names[0]), 'utf8').trim();
        handler(command, name, f.root);
    }, 2);
    return () => clearInterval(timer);
}
(async function () {
    assert.deepEqual(parseOutput('<<<TIZ0WN x start uptime=1 uid=0\nhello\n<<<TIZ0WN x end rc=7\n'),
        {exit_code: 7, timed_out: false, stdout: 'hello', stderr: ''});
    const f = setup();
    try {
        assert.deepEqual(f.queue.ready(), {ready: true, reason: null});
        const stop = worker(f, (command, name, root) => {
            assert.equal(command, 'id');
            const out = '<<<TIZ0WN ' + name + ' start uptime=2 uid=0\nuid=0(root) gid=0(root)\n<<<TIZ0WN ' + name + ' end rc=0\n';
            fs.writeFileSync(path.join(root, 'cmd', 'out', name + '.txt'), out, {mode: 438});
            fs.writeFileSync(path.join(root, 'cmd', 'out', name + '.done'), '');
        });
        const identity = await f.queue.verify(2000);
        stop();
        assert.deepEqual(identity, {uid: 0, gid: 0, pid: 1234});
        assert.equal(fs.readdirSync(path.join(f.root, 'cmd', 'out')).length, 0, 'completed queue results are cleaned up');
    } finally { fs.rmSync(f.root, {recursive: true, force: true}); }

    const g = setup();
    try {
        const stop = worker(g, (command, name, root) => {
            fs.writeFileSync(path.join(root, 'cmd', 'out', name + '.txt'), '<<<TIZ0WN ' + name + ' start uid=0\nok\n<<<TIZ0WN ' + name + ' end rc=0\n');
            fs.writeFileSync(path.join(root, 'cmd', 'out', name + '.done'), '');
        });
        const result = await g.queue.execute('echo ok', 2000);
        stop();
        assert.deepEqual(result, {exit_code: 0, timed_out: false, stdout: 'ok', stderr: ''});
    } finally { fs.rmSync(g.root, {recursive: true, force: true}); }

    const h = setup();
    try {
        const result = await h.queue.execute('sleep 30', 1000);
        assert.equal(result.timed_out, true);
        assert.equal(result.exit_code, -1);
    } finally { fs.rmSync(h.root, {recursive: true, force: true}); }

    const i = setup();
    try {
        fs.chmodSync(path.join(i.root, 'cmd', 'out'), 0);
        assert.equal(i.queue.ready().ready, false, 'an unreadable output directory is not considered ready');
        fs.chmodSync(path.join(i.root, 'cmd', 'out'), 493);
    } finally { fs.rmSync(i.root, {recursive: true, force: true}); }
    console.log('PASS Tiz0wn queue adapter: empty completion marker, framed output, UID-0 verification and timeouts');
})().catch(error => { console.error(error); process.exitCode = 1; });
