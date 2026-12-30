'use strict';
// Vetro-side adapter for an already-running Tiz0wn file queue.
// The Tiz0wn agent itself remains installed and managed on the TV.
var fs = require('fs');
var path = require('path');
var crypto = require('crypto');

function failure(code, message) {
    var e = new Error(message);
    e.code = code;
    return e;
}
function regularFile(file) {
    try {
        var st = fs.lstatSync(file);
        return st.isFile() && !st.isSymbolicLink();
    } catch (e) { return false; }
}
function directory(file) {
    try {
        var st = fs.lstatSync(file);
        return st.isDirectory() && !st.isSymbolicLink();
    } catch (e) { return false; }
}
function parseOutput(raw) {
    var lines = String(raw || '').split('\n');
    var output = [];
    var exitCode = 0;
    for (var i = 0; i < lines.length; i++) {
        if (lines[i].indexOf('<<<TIZ0WN') === 0) {
            var match = lines[i].match(/end rc=(\d+)/);
            if (match) exitCode = parseInt(match[1], 10);
            continue;
        }
        output.push(lines[i]);
    }
    var text = output.join('\n');
    if (text.charAt(text.length - 1) === '\n') text = text.slice(0, -1);
    return {exit_code: exitCode, timed_out: false, stdout: text, stderr: ''};
}

function Tiz0wnQueue(options) {
    options = options || {};
    this.root = options.root || '/opt/usr/share/tvroot';
    this.input = path.join(this.root, 'cmd', 'in');
    this.output = path.join(this.root, 'cmd', 'out');
    this.pollMs = options.pollMs || 250;
    this.randomBytes = options.randomBytes || function (n) { return crypto.randomBytes(n); };
}
Tiz0wnQueue.prototype.ready = function () {
    if (!regularFile(path.join(this.root, 'enable')) ||
        !regularFile(path.join(this.root, 'agent.pid')) ||
        !directory(path.join(this.root, 'cmd')) ||
        !directory(this.input) || !directory(this.output)) {
        return {ready: false, reason: 'bridge-not-running'};
    }
    try {
        fs.accessSync(this.input, fs.W_OK);
        fs.accessSync(this.output, fs.R_OK);
    } catch (e) {
        return {ready: false, reason: e.code === 'EACCES' ? 'bridge-permissions' : 'bridge-queue-unavailable'};
    }
    return {ready: true, reason: null};
};
Tiz0wnQueue.prototype.agentPid = function () {
    try {
        var value = fs.readFileSync(path.join(this.root, 'agent.pid'), 'utf8').trim();
        var pid = value.split(/\s+/)[0];
        return /^[0-9]+$/.test(pid) ? Number(pid) : null;
    } catch (e) { return null; }
};
Tiz0wnQueue.prototype.execute = function (command, timeoutMs) {
    var self = this;
    return new Promise(function (resolve, reject) {
        if (typeof command !== 'string' || !command.length || command.length > 262144) {
            reject(failure('invalid-root-command', 'Invalid or oversized root command'));
            return;
        }
        var state = self.ready();
        if (!state.ready) {
            reject(failure(state.reason, 'The existing Tiz0wn command queue is not available'));
            return;
        }
        var name = 'v_' + Date.now() + '_' + self.randomBytes(8).toString('hex');
        var temporary = path.join(self.input, name + '.sh.tmp');
        var job = path.join(self.input, name + '.sh');
        var result = path.join(self.output, name + '.txt');
        var done = path.join(self.output, name + '.done');
        var timeout = Number(timeoutMs) || 30000;
        if (!isFinite(timeout) || timeout < 1000) timeout = 1000;
        if (timeout > 120000) timeout = 120000;
        try {
            // The agent only consumes *.sh files. Rename publishes the complete command atomically.
            fs.writeFileSync(temporary, command + '\n', {mode: 384});
            fs.renameSync(temporary, job);
        } catch (e) {
            try { fs.unlinkSync(temporary); } catch (ignore) {}
            reject(failure('bridge-submit-failed', 'Could not submit a job to the Tiz0wn queue: ' + (e.message || e)));
            return;
        }
        var started = Date.now();
        function later() { setTimeout(poll, self.pollMs); }
        function poll() {
            if (Date.now() - started >= timeout) {
                resolve({exit_code: -1, timed_out: true, stdout: '', stderr: 'timeout'});
                return;
            }
            var marker;
            try { marker = fs.lstatSync(done); }
            catch (e) { later(); return; }
            if (!marker.isFile() || marker.isSymbolicLink()) {
                reject(failure('bridge-invalid-result', 'The Tiz0wn result marker is not a regular file'));
                return;
            }
            var raw;
            try {
                // The bridge must make completed output readable by the Vetro service UID.
                raw = fs.readFileSync(result, 'utf8');
            } catch (e) {
                reject(failure(e.code === 'EACCES' ? 'bridge-output-unreadable' : 'bridge-result-missing',
                    'The Tiz0wn result is not readable; check the bridge output-file permissions'));
                return;
            }
            var parsed = parseOutput(raw);
            try { fs.unlinkSync(done); } catch (ignoreDone) {}
            try { fs.unlinkSync(result); } catch (ignoreResult) {}
            resolve(parsed);
        }
        later();
    });
};
Tiz0wnQueue.prototype.verify = function (timeoutMs) {
    var self = this;
    var available = this.ready();
    if (!available.ready) {
        return Promise.reject(failure(available.reason, 'The existing Tiz0wn agent or its command queue is unavailable'));
    }
    return this.execute('id', timeoutMs || 8000).then(function (result) {
        if (result.timed_out) throw failure('bridge-command-timeout', 'Tiz0wn did not complete its root identity check');
        if (result.exit_code !== 0) throw failure('bridge-identity-check-failed', 'Tiz0wn could not complete its root identity check');
        var uid = /\buid=(\d+)/.exec(result.stdout);
        var gid = /\bgid=(\d+)/.exec(result.stdout);
        if (!uid || uid[1] !== '0') {
            throw failure('bridge-not-root', 'The existing Tiz0wn queue did not confirm UID 0');
        }
        return {uid: 0, gid: gid ? Number(gid[1]) : null, pid: self.agentPid()};
    });
};

module.exports = {Tiz0wnQueue: Tiz0wnQueue, parseOutput: parseOutput};
