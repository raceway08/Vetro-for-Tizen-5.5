'use strict';
// Optional TV platform adapter. App code knows only start/stop/status/execute/install.
var fs = require('fs');
var path = require('path');
var crypto = require('crypto');
var sdb = require('./sdb.js');
var rootPreflight = require('./root-preflight.js');
var checkTarget = rootPreflight.checkTarget;
var createSigningKeyPair = rootPreflight.createSigningKeyPair;
var createPreflightRunner = require('./root-preflight-capture.js').createRunner;
var tarGz = require('./tar.js').tarGz;
var RootAgentServer = require('./root-agent.js').RootAgentServer;
var TunnelServer = require('./sdb-tunnel.js').TunnelServer;
var retryPolicy = require('./retry-policy.js');
var rootAgentWorker = require('./root-agent-worker.js');
var SDB_TUNNEL_PORT = 26201;
var SDB_TUNNEL_PORT_ERROR = null;
(function () {
    // Node 4.4 has no Number.isInteger. Reject out-of-range or non-integer
    // values instead of silently falling back to the default port.
    var raw = process.env.VETRO_SDB_TUNNEL_PORT;
    if (raw === undefined || raw === '') return;
    var n = Number(raw);
    if (!isFinite(n) || Math.floor(n) !== n || n < 1 || n > 65535) {
        SDB_TUNNEL_PORT_ERROR = 'invalid VETRO_SDB_TUNNEL_PORT: ' + raw;
        return;
    }
    SDB_TUNNEL_PORT = n;
})();
var tunnelServer = null;
var SDB_ACCESS_FILE = '/opt/usr/home/owner/share/vetro-sdb-access.json';
var debloatCommands = require('./debloat-commands.js');
var STAGE = '/home/owner/share/tmp/sdk_tools';
// Use the existing Tiz0wn root agent by default; the legacy SDB archive path
// remains available as an explicit opt-out for older test setups.
var ROOT_BACKEND = process.env.VETRO_ROOT_BACKEND === 'sdb-archive' ? 'sdb-archive' : 'tiz0wn';

var state = {
    when: new Date().toISOString(),
    self: selfIdentity(),
    attempts: [],
    prepared: false,
    running: false,
    unsupported: false,
    rooting: { backend: ROOT_BACKEND, phase: 'stopped', failure: null },
    sdbTunnel: { listening: false },
    agent: { connected: false },
    manualRoot: null
};

function selfIdentity() {
    var status = '';
    try { status = fs.readFileSync('/proc/self/status', 'utf8'); } catch (e) { }
    function field(n) { var m = status.match(new RegExp('^' + n + ':\\s*(.*)$', 'm')); return m ? m[1].trim() : null; }
    var smack = null;
    try { smack = fs.readFileSync('/proc/self/attr/current', 'utf8').trim(); } catch (e) { }
    return { pid: process.pid, uid: (typeof process.getuid === 'function') ? process.getuid() : null,
        cap_eff: field('CapEff'), smack: smack, node: process.version || null };
}

function buildInjection(command) {
    // One gate per attempt: SDB may deliver an attempt twice, but a later
    // relaunch must not inherit a gate left by an earlier agent lifetime.
    var gate = crypto.randomBytes(8).toString('hex');
    var script = '/bin/mkdir /tmp/s-' + gate + ' 2>/dev/null&&{ ' + command + ';}';
    var b64 = Buffer.from(script, 'utf8').toString('base64');
    return 'new2.tpk`printf${IFS}%s${IFS}' + b64 + '|base64${IFS}-d|bash`.tpk';
}

// Node 4.4 has no String.prototype.padStart and no destructuring.
function hex2(b) { return (b < 16 ? '0' : '') + b.toString(16); }
var pkg = 'archive-root-' + Array.from(crypto.randomBytes(8)).map(hex2).join('');

function ensureDir(p) {
    // Node 4.4 fs.mkdirSync has no {recursive:true} and throws EEXIST.
    var parts = p.split('/').filter(function (s) { return s; });
    var current = p.charAt(0) === '/' ? '' : '.';
    parts.forEach(function (name) {
        current += '/' + name;
        try { fs.mkdirSync(current, 511 /* 0o777, as the recursive form did */); } catch (e) {
            if (e.code !== 'EEXIST') throw e;
        }
    });
    return p;
}

// The .NET agent remains the default. Tizen 5.5 runs the web service on
// Node 4.4.3, whose bundled libuv 1.8.0 aborts in uv_close even for a trivial
// child_process.spawn(). For that exact runtime pair, the signed archive
// starts a small shell worker and a Node agent joined by FIFOs instead.
function shellQuote(value) {
    return "'" + String(value).replace(/'/g, "'\\''") + "'";
}


var manualRootRuntime = null;

// Tizen 5.5 bridge bootstrap. The already-persistent Tiz0wn root supervisor
// starts this authenticated Node/FIFO agent when the Vetro service is alive.
// The installer is run once from an existing root channel; no firmware is modified.
function createManualRootBootstrap(agentPort) {
    if (process.version !== 'v4.4.3') return null;

    var identity = selfIdentity();
    if (!identity || typeof identity.uid !== 'number' || identity.uid <= 0 || !identity.smack) {
        throw new Error('Vetro service identity could not be established');
    }

    var dir = ensureDir(STAGE + '/' + pkg + '/manual-root');
    fs.chmodSync(dir, 448 /* 0700 */);

    var agentSource = fs.readFileSync(path.join(__dirname, 'root-agent-node.js'));
    var workerSource = new Buffer(rootAgentWorker, 'utf8');
    var supervisorSource = fs.readFileSync(path.join(__dirname, 'tiz0wn-boot-supervisor.sh'));
    var installerSource = fs.readFileSync(path.join(__dirname, 'tiz0wn-install-supervisor.sh'));
    var agentPath = path.join(dir, 'root-agent.js');
    var workerPath = path.join(dir, 'worker.sh');
    var tokenPath = path.join(dir, 'root-agent.token');
    var startPath = path.join(dir, 'start.sh');
    var supervisorPath = path.join(dir, 'boot-supervisor.sh');
    var installPath = path.join(dir, 'install-supervisor.sh');

    fs.writeFileSync(agentPath, agentSource, {mode: 384 /* 0600 */});
    fs.writeFileSync(workerPath, workerSource, {mode: 384 /* 0600 */});
    fs.writeFileSync(tokenPath, secretB64 + '\n', {mode: 384 /* 0600 */});
    fs.writeFileSync(supervisorPath, supervisorSource, {mode: 384 /* 0600 */});
    fs.writeFileSync(installPath, installerSource, {mode: 384 /* 0600 */});
    fs.writeFileSync(path.join(dir, 'service.pid'), String(identity.pid) + '\n', {mode: 384});
    fs.writeFileSync(path.join(dir, 'service.uid'), String(identity.uid) + '\n', {mode: 384});
    fs.writeFileSync(path.join(dir, 'service.smack'), String(identity.smack) + '\n', {mode: 384});
    fs.writeFileSync(path.join(dir, 'agent.port'), String(Number(agentPort)) + '\n', {mode: 384});
    fs.chmodSync(agentPath, 384);
    fs.chmodSync(workerPath, 384);
    fs.chmodSync(tokenPath, 384);
    fs.chmodSync(supervisorPath, 384);
    fs.chmodSync(installPath, 384);

    var agentHash = crypto.createHash('sha256').update(agentSource).digest('hex');
    var workerHash = crypto.createHash('sha256').update(workerSource).digest('hex');
    var script = [
        '#!/bin/sh',
        'set -eu',
        'umask 077',
        'BASE=' + shellQuote(dir),
        'PORT=' + Number(agentPort),
        'if [ "$(id -u 2>/dev/null)" != "0" ] || [ "$(id -g 2>/dev/null)" != "0" ]; then echo "ERROR: Tiz0wn root identity is required" >&2; exit 71; fi',
        'CONTEXT=$(/bin/cat /proc/self/attr/current 2>/dev/null || true)',
        'case "$CONTEXT" in System|System::Privileged) : ;; *) echo "ERROR: unexpected Tiz0wn root context: $CONTEXT" >&2; exit 72 ;; esac',
        'OPENSSL=$(command -v openssl 2>/dev/null || true)',
        'if [ -z "$OPENSSL" ]; then echo "ERROR: openssl is required" >&2; exit 73; fi',
        'check_hash() { actual=$("$OPENSSL" dgst -sha256 "$1" 2>/dev/null | awk \'{print $NF}\'); [ "$actual" = "$2" ] || { echo "ERROR: SHA-256 mismatch: $1" >&2; exit 74; }; }',
        'check_hash "$BASE/root-agent.js" ' + agentHash,
        'check_hash "$BASE/worker.sh" ' + workerHash,
        'if [ ! -s "$BASE/root-agent.token" ]; then echo "ERROR: Vetro root-agent token is unavailable" >&2; exit 75; fi',
        'RUN_ID=$(/bin/cat /proc/sys/kernel/random/uuid 2>/dev/null || date +%s)-$$',
        'WORKDIR="$BASE/work-$RUN_ID"',
        '/bin/mkdir -m 700 "$WORKDIR"',
        '/usr/bin/mkfifo "$WORKDIR/commands" "$WORKDIR/results" "$WORKDIR/stdout" "$WORKDIR/stderr"',
        '/bin/chmod 600 "$WORKDIR/commands" "$WORKDIR/results" "$WORKDIR/stdout" "$WORKDIR/stderr"',
        'NODE_SOURCE=$(/bin/cat "$BASE/root-agent.js")',
        'WORKER_SOURCE=$(/bin/cat "$BASE/worker.sh")',
        '/usr/bin/setsid /bin/sh -c "$WORKER_SOURCE" vetro-worker "$WORKDIR" </dev/null >"$BASE/worker-$RUN_ID.log" 2>&1 &',
        'WORKER_PID=$!',
        '/usr/bin/setsid /usr/bin/node -e "$NODE_SOURCE" -- --vetro-eval "$BASE/root-agent.token" "$PORT" "$BASE/status-$RUN_ID" "$BASE/agent-$RUN_ID.log" "$WORKDIR" </dev/null >"$BASE/node-$RUN_ID.console" 2>&1 &',
        'NODE_PID=$!',
        'NODE_STAT=$(/bin/cat "/proc/$NODE_PID/stat")',
        'NODE_STAT_TAIL=${NODE_STAT##*) }',
        'NODE_START=$(printf "%s\\n" "$NODE_STAT_TAIL" | awk \'{print $20}\')',
        'case "$NODE_START" in \'\'|*[!0-9]*) echo "ERROR: could not identify launched agent PID" >&2; exit 76 ;; esac',
        'printf "%s %s %s\\n" "$NODE_PID" "$NODE_START" "$WORKER_PID" >"$BASE/active.pids.tmp"',
        '/bin/chmod 600 "$BASE/active.pids.tmp"',
        '/bin/mv -f "$BASE/active.pids.tmp" "$BASE/active.pids"',
        'echo "Vetro Tiz0wn root agent launched"',
        'echo "agent pid: $NODE_PID"',
        'echo "worker pid: $WORKER_PID"',
        'echo "Check Vetro /status for authenticated UID 0."'
    ].join('\n') + '\n';

    fs.writeFileSync(startPath, script, {mode: 448 /* 0700 */});
    fs.chmodSync(startPath, 448);
    manualRootRuntime = {
        dir: dir,
        tokenPath: tokenPath,
        startPath: startPath,
        supervisorPath: supervisorPath,
        installPath: installPath,
        port: agentPort
    };
    state.manualRoot = {
        available: true,
        state: 'waiting-for-supervisor',
        bootstrapPath: startPath,
        supervisorPath: supervisorPath,
        installPath: installPath,
        port: agentPort,
        serviceUid: identity.uid,
        serviceSmack: identity.smack,
        method: 'tiz0wn-persistent-boot-supervisor',
        note: 'Install the supervisor once into the existing Tiz0wn boot script; it launches only for this authenticated Vetro service identity.'
    };
    return manualRootRuntime;
}


function refreshManualRootToken() {
    if (!manualRootRuntime || !state.running) return;
    try {
        fs.writeFileSync(manualRootRuntime.tokenPath, secretB64 + '\n', {mode: 384 /* 0600 */});
        fs.chmodSync(manualRootRuntime.tokenPath, 384);
        state.manualRoot.state = ROOT_BACKEND === 'tiz0wn' ? 'waiting-for-supervisor' : 'ready-to-launch';
    } catch (e) {
        state.manualRoot.state = 'bootstrap-unavailable';
        state.manualRoot.error = 'token-refresh-failed';
    }
}


function consumeManualRootToken() {
    if (!manualRootRuntime) return;
    try { fs.unlinkSync(manualRootRuntime.tokenPath); } catch (e) {}
    if (state.manualRoot) state.manualRoot.state = 'connected';
}

function buildLaunchScript(agentPort, hostCommand, useNodeFifo) {
    var staging = STAGE + '/' + pkg;
    if (!useNodeFifo) {
        return '#!/bin/sh\n' +
            hostCommand + ' ' + staging + '/SamsungTvRootAgent.dll ' +
            '127.0.0.1 ' + agentPort + ' ' +
            staging + '/root-agent.token ' +
            staging + ' </dev/null >' + staging + '/root-agent.log 2>&1 &\n';
    }

    var nodeAgent = fs.readFileSync(path.join(__dirname, 'root-agent-node.js'));
    var worker = new Buffer(rootAgentWorker, 'utf8');
    var nodeB64 = new Buffer(nodeAgent).toString('base64');
    var workerB64 = new Buffer(worker).toString('base64');

    return '#!/bin/sh\n' +
        'umask 077\n' +
        'PATH=/usr/bin:/bin\nexport PATH\n' +
        'STAGING=' + shellQuote(staging) + '\n' +
        'WORKDIR="$STAGING/agent-runtime-$$"\n' +
        '/bin/mkdir -m 700 "$WORKDIR" || exit 1\n' +
        "printf '%s' " + shellQuote(nodeB64) + ' | /usr/bin/base64 -d > "$WORKDIR/agent.js" || exit 1\n' +
        "printf '%s' " + shellQuote(workerB64) + ' | /usr/bin/base64 -d > "$WORKDIR/worker.sh" || exit 1\n' +
        '/usr/bin/mkfifo "$WORKDIR/commands" "$WORKDIR/results" "$WORKDIR/stdout" "$WORKDIR/stderr" || exit 1\n' +
        '/bin/chmod 600 "$WORKDIR/commands" "$WORKDIR/results" "$WORKDIR/stdout" "$WORKDIR/stderr" "$WORKDIR/agent.js" "$WORKDIR/worker.sh" || exit 1\n' +
        'WORKER_SOURCE=$(/bin/cat "$WORKDIR/worker.sh") || exit 1\n' +
        '/usr/bin/setsid /bin/sh -c "$WORKER_SOURCE" vetro-worker "$WORKDIR" </dev/null >/dev/null 2>&1 &\n' +
        '/usr/bin/setsid /usr/bin/node "$WORKDIR/agent.js" "$STAGING/root-agent.token" ' + agentPort + ' "$STAGING/root-agent.status" "$STAGING/root-agent.log" "$WORKDIR" </dev/null >/dev/null 2>&1 &\n';
}

// Every service start stages a new archive-root-<id> folder and a signed archive in on-demand/, and nothing
// removed the earlier ones (150+ folders, ~10 MB on a nearly full /opt after a few weeks). The current one and
// the newest few others stay, and so does any folder a running process still has on its command line.
var STAGE_KEEP = 3;
function stageInUse() {
    var used = '';
    try {
        fs.readdirSync('/proc').forEach(function (d) {
            if (!/^\d+$/.test(d)) return;
            try { used += fs.readFileSync('/proc/' + d + '/cmdline', 'utf8') + '\n'; } catch (e) {}
        });
    } catch (e) {}
    return used;
}
// Node 12 on the TV has no fs.rmSync.
function removeTree(p) {
    var st = fs.lstatSync(p);
    if (st.isDirectory()) {
        fs.readdirSync(p).forEach(function (n) { removeTree(p + '/' + n); });
        fs.rmdirSync(p);
    } else fs.unlinkSync(p);
}
function cleanStage(keep) {
    var removed = [];
    var onDemand = STAGE + '/on-demand';
    var used = stageInUse();
    var dirs = fs.readdirSync(STAGE).filter(function (n) {
        return /^archive-root-[0-9a-f]{16}$/.test(n) && n !== keep;
    }).map(function (n) {
        var t = 0;
        try { var st = fs.statSync(STAGE + '/' + n); t = st.mtimeMs || +st.mtime || 0; } catch (e) {}
        return { name: n, time: t };
    }).sort(function (a, b) { return b.time - a.time; });
    var spared = {};
    spared[keep] = true;
    dirs.forEach(function (d, i) {
        if (i < STAGE_KEEP - 1 || used.indexOf(d.name) >= 0) { spared[d.name] = true; return; }
        try { removeTree(STAGE + '/' + d.name); removed.push(d.name); } catch (e) {}
    });
    // Archives in on-demand/ whose folder is gone (or never existed) have no use.
    try {
        fs.readdirSync(onDemand).forEach(function (n) {
            var m = /^(archive-root-[0-9a-f]{16})\.tar\.gz(\.signature)?$/.exec(n);
            if (m && !spared[m[1]]) { try { fs.unlinkSync(onDemand + '/' + n); } catch (e) {} }
        });
    } catch (e) {}
    return removed;
}

function prepare(agentPort, runtime, signingKeys, hostCommand) {
    if (!signingKeys || typeof signingKeys.privateKeyPem !== 'string' || typeof signingKeys.publicKeyPem !== 'string') {
        throw new Error('per-start signing key pair is unavailable');
    }

    var staging = ensureDir(STAGE + '/' + pkg);
    var onDemand = ensureDir(STAGE + '/on-demand');

    var bundle = path.join(__dirname, '..', 'payload');
    if (runtime === '6.0') bundle = path.join(bundle, 'net6');
    var names = [
        'SamsungTvArchiveRoot.dll', 'SamsungTvArchiveRoot.runtimeconfig.json', 'SamsungTvArchiveRoot.deps.json',
        'SamsungTvRootAgent.dll', 'SamsungTvRootAgent.runtimeconfig.json', 'SamsungTvRootAgent.deps.json'
    ];
    names.forEach(function (n) {
        var sourceName = runtime === '3.0' ? n.replace(/\.(dll|runtimeconfig\.json|deps\.json)$/, '.tizen55.$1') : n;
        var data = fs.readFileSync(path.join(bundle, sourceName));
        if (/\.runtimeconfig\.json$/.test(n)) {
            var config = JSON.parse(data.toString('utf8'));
            config.runtimeOptions.rollForward = runtime === '6.0' ? 'Major' : 'LatestPatch';
            data = JSON.stringify(config);
        }
        fs.writeFileSync(path.join(staging, n), data);
    });

    fs.writeFileSync(path.join(staging, 'public.pem'), signingKeys.publicKeyPem);
    fs.writeFileSync(path.join(staging, 'passwd'), 'owner:x:0:0:owner:/home/owner:/bin/sh\n');

    var useNodeFifo = runtime === '3.0' && process.version === 'v4.4.3';
    var launch = buildLaunchScript(agentPort, hostCommand, useNodeFifo);
    state.rootAgentBackend = useNodeFifo ? 'node-fifo' : 'dotnet';
    var tarBuf = tarGz([{ name: 'launch.sh', data: launch, mode: 448 /* 0o700 */, mtime: 0 }]);
    var signer = crypto.createSign('RSA-SHA256');
    signer.update(tarBuf);
    var signature = signer.sign(signingKeys.privateKeyPem);

    fs.writeFileSync(path.join(onDemand, pkg + '.tar.gz'), tarBuf);
    fs.writeFileSync(path.join(onDemand, pkg + '.tar.gz.signature'), signature);

    // Housekeeping only: a failure here must never fail the preparation.
    var removed = 0;
    try { removed = cleanStage(pkg).length; } catch (e) {}
    state.preparedRuntime = runtime;
    state.prepared = true;
    state.staging = { pkg: pkg, dir: staging, onDemand: path.join(onDemand, pkg + '.tar.gz'), removedOld: removed };
}

// --- root agent lifecycle -------------------------------------------------
var secret = crypto.randomBytes(32);
var secretB64 = secret.toString('base64');
var agentServer = null;
var agentConnected = false;
var launchClient = null;   // temporary SDB connection during launch
var launching = false;
var relaunchTimer = null;
var launchGen = 0;        // invalidates stale retry timers
var launchFailures = 0;   // consecutive failed launches since the agent last connected: drives the retry delay

// Wake. The TV stops sdbd at standby, which ends the agent; it starts sdbd again at wake. After the loss of an agent that had
// been connected for a while, a refused SDB handshake is tried again every FAST_RETRY_MS (instead of the backoff below) for
// FAST_WINDOW_MS of time the TV is awake, so at wake the agent is launched as soon as sdbd answers, not when a backoff timer
// armed before the TV suspended happens to fire. Awake time is the monotonic clock (process.hrtime): like libuv's timers it
// stops while the TV is suspended. Only refused handshakes are retried this fast: they are local socket calls and start no
// process on the TV. These retries do not grow launchFailures, and a repeat of the same failure is not written to the log.
var FAST_RETRY_MS = 2000, FAST_WINDOW_MS = 120000, STABLE_MS = 30000;
var lossHr = null;          // process.hrtime() when a stable agent was lost; null when there is nothing to recover fast
var lastFailure = null;     // 'stage:code' of the last failed attempt, for the log de-duplication in the fast window
var agentListeners = [];    // onAgent(fn): fn(true) once the agent is connected, fn(false) when it is lost
// In memory only (never in `state`, which is written to flash at every connect and loss), merged in status():
// firstConnect: the first connect of this run; reconnect: the last recovery after a loss. Times in ms. awakeMs is on the
// monotonic clock (without the time the TV was suspended), wallMs on the wall clock (with it); stages is the attempt that
// connected: handshakeMs (SDB connect), preflightMs, prepareMs, dispatchMs (the launch command), callbackMs (launch command
// sent to agent connected).
var timing = {firstConnect: null, reconnect: null, losses: 0};
var startHr = null, loss = null, attemptTimes = null;
function hrMs(since) { var d = process.hrtime(since); return Math.round(d[0] * 1000 + d[1] / 1e6); }
function notifyAgent(up) { agentListeners.slice().forEach(function (fn) { try { fn(up); } catch (e) { /* a listener never breaks the adapter */ } }); }
function fastRetry() { return lossHr !== null && hrMs(lossHr) < FAST_WINDOW_MS && /^sdb-handshake:/.test(lastFailure || ''); }

function pushAttempt(entry) {
    state.attempts.push(entry);
    if (state.attempts.length > 40) state.attempts.shift();
}

// Report only phases we can observe. An SDB stream finishing does not prove
// injection or archive execution succeeded; only authenticated AUTH proves root.
function rootPhase(phase) { if (state.rooting.phase !== phase) phaseAt = Date.now(); state.rooting.phase = phase; }

// The TV screen asks for an attempt now (opening Vetro, OK on Check again). A few failures right after an install leave the
// backoff waiting minutes, and root then connected "suddenly" when the timer fired. Only a relaunch that waits (for its backoff
// timer, or for an agent that has not called back for a minute) starts at once, at most every 20 s: a launch in progress is
// never cut, and the failure count is kept, so a TV that can never get root still backs off.
var RETRY_NOW_MS = 20000, STALE_CALLBACK_MS = 60000, retryNowAt = 0, phaseAt = 0;
function retryNow() {
    if (!state.running || state.unsupported || agentConnected || launching || !agentServer) return false;
    if (ROOT_BACKEND === 'tiz0wn') {
        if (!manualRootRuntime) return false;
        refreshManualRootToken();
        state.rooting.failure = null;
        rootPhase('waiting-for-tiz0wn');
        persist();
        return true;
    }
    var waiting = !!relaunchTimer || (state.rooting.phase === 'agent-callback' && Date.now() - phaseAt > STALE_CALLBACK_MS);
    if (!waiting || Date.now() - retryNowAt < RETRY_NOW_MS) return false;
    retryNowAt = Date.now();
    if (relaunchTimer) { clearTimeout(relaunchTimer); relaunchTimer = null; }
    relaunch();
    return true;
}
function rootFailure(stage, code) {
    state.rooting.failure = { stage: stage, code: code };
}
function transportCode(error) {
    var codes = ['sdbRefused', 'sdbTimeout', 'sdbReset', 'sdbAuthRequired', 'sdbError',
        'sdbClosed', 'sdbStreamFailed', 'sdbStreamError'];
    return error && codes.indexOf(error.code) >= 0 ? error.code : 'sdbError';
}

// sdbd accepts a single host connection. When the tunnel is listening it owns
// that connection and multiplexes every client, so Vetro must go through it too
// instead of opening a competing direct connection to 26101.
function sdbTarget() {
    var tunnel = state.sdbTunnel;
    if (tunnel && tunnel.listening && tunnel.port) {
        return { host: '127.0.0.1', port: tunnel.port, timeout: 8000 };
    }
    return { host: '127.0.0.1', port: 26101, timeout: 8000 };
}

function readSdbPreference() {
    try {
        var saved = JSON.parse(fs.readFileSync(SDB_ACCESS_FILE, 'utf8'));
        if (!saved || typeof saved.enabled !== 'boolean') throw new Error('Invalid saved SDB access state');
        return saved.enabled;
    } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}
function sdbAccess() {
    return {available: !!tunnelServer && state.sdbTunnel.listening === true,
        enabled: readSdbPreference(), active: !!tunnelServer && tunnelServer.lanEnabled === true && state.sdbTunnel.listening === true,
        port: state.sdbTunnel.port || SDB_TUNNEL_PORT};
}
function setSdbAccess(enabled) {
    return Promise.resolve().then(function () {
        if (typeof enabled !== 'boolean') throw new Error('Invalid SDB access state');
        if (enabled && (!tunnelServer || !state.sdbTunnel.listening)) throw new Error('SDB tunnel is not available');
        var tmp = SDB_ACCESS_FILE + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify({enabled: enabled}) + '\n', {mode: 384});
        fs.renameSync(tmp, SDB_ACCESS_FILE);
        if (tunnelServer) tunnelServer.setLan(enabled);
        var result = sdbAccess();
        if (result.enabled !== enabled || (tunnelServer && result.active !== enabled)) throw new Error('SDB access was not confirmed');
        return result;
    });
}

// The tunnel's port can still be held by an older Vetro on its way out (the package installed over a running one: the old
// service is ended a few seconds after this one starts). With a single try the tunnel stayed down until the next restart
// of the service. Only "address in use" is tried again, every TUNNEL_RETRY_MS, at most TUNNEL_RETRIES times.
var TUNNEL_RETRY_MS = 5000, TUNNEL_RETRIES = 24;
var tunnelRetryTimer = null;
function openTunnel(done) {
    var enabled = false;
    try { enabled = readSdbPreference(); } catch (e) { /* unreadable settings never grant LAN access */ }
    // One shared listener/pool: the admission gate changes without interrupting Vetro's local SDB streams.
    var server = new TunnelServer({ port: SDB_TUNNEL_PORT, bindHost: '0.0.0.0', lanEnabled: enabled });
    tunnelServer = server;
    server.start(function (err, port) {
        // A stop() during startup replaced the server: do not resume launching.
        if (tunnelServer !== server) { if (!err) server.close(); return; }
        state.sdbTunnel = err
            ? { listening: false, error: String(err.message || err) }
            : { listening: true, port: port };
        done(err);
    });
}
function retryTunnel(left) {
    if (tunnelRetryTimer) clearTimeout(tunnelRetryTimer);
    tunnelRetryTimer = setTimeout(function () {
        tunnelRetryTimer = null;
        if (!state.running || !tunnelServer || state.sdbTunnel.listening) return;
        tunnelServer.close();
        openTunnel(function (err) { if (err && err.code === 'EADDRINUSE' && left > 1) retryTunnel(left - 1); });
    }, TUNNEL_RETRY_MS);
}

function startTunnel(cb) {
    if (SDB_TUNNEL_PORT_ERROR) {
        state.sdbTunnel = { listening: false, error: SDB_TUNNEL_PORT_ERROR };
        cb();
        return;
    }
    openTunnel(function (err) {
        if (err && err.code === 'EADDRINUSE') retryTunnel(TUNNEL_RETRIES);
        cb();
    });
}

function startAgent() {
    if (state.running) return;
    state.running = true;
    // Regenerate launch.sh for the current listener port on each lifecycle.
    state.prepared = false;
    state.unsupported = false;
    state.rooting = { backend: ROOT_BACKEND, phase: ROOT_BACKEND === 'tiz0wn' ? 'waiting-for-tiz0wn' : 'preparing', failure: null };
    agentServer = new RootAgentServer({
        secret: secret,
        onConnect: function (conn) {
            if (!state.running) { conn._socket.destroy(); return; }
            consumeManualRootToken();
            if (relaunchTimer) { clearTimeout(relaunchTimer); relaunchTimer = null; }
            agentConnected = true;
            // A connected agent ends any launch still in flight (it would otherwise keep `launching` set and
            // block every later relaunch), and the next outage starts again from the short retry delay.
            launching = false;
            launchFailures = 0;
            var stages = attemptTimes ? Object.assign({}, attemptTimes.ms, attemptTimes.dispatchHr ? {callbackMs: hrMs(attemptTimes.dispatchHr)} : {}) : null;
            if (loss) timing.reconnect = {lostAt: loss.at, connectedFor: loss.connectedFor, awakeMs: hrMs(loss.hr), wallMs: Date.now() - loss.at, attempts: loss.attempts, stages: stages};
            else if (!timing.firstConnect && startHr) timing.firstConnect = {ms: hrMs(startHr), stages: stages};
            loss = null; lossHr = null; lastFailure = null; attemptTimes = null;
            rootPhase('connected');
            state.rooting.failure = null;
            state.agent = {
                connected: true,
                pid: conn.identity.pid,
                uid: conn.identity.uid,
                gid: conn.identity.gid,
                cap_eff: conn.identity.cap_eff,
                smack: conn.identity.smack,
                at: Date.now()
            };
            pushAttempt({ t: Date.now(), phase: 'agent-connected', output: 'uid=' + conn.identity.uid + ' cap=' + conn.identity.cap_eff });
            persist();
            // The agent has detached; release any remaining launch connection.
            if (launchClient) { try { sdb.close(launchClient); } catch (e) {} launchClient = null; }
            notifyAgent(true);
        },
        onClose: function () {
            if (!state.running) return;
            var connectedFor = state.agent && state.agent.at ? Date.now() - state.agent.at : 0;
            refreshManualRootToken();
            agentConnected = false;
            state.agent = { connected: false };
            timing.losses++;
            loss = {at: Date.now(), hr: process.hrtime(), connectedFor: connectedFor, attempts: 0};
            // Only an agent that had been up for a while is recovered fast: one that dies right after connecting keeps the backoff.
            lossHr = connectedFor >= STABLE_MS ? loss.hr : null;
            lastFailure = lossHr ? 'sdb-handshake:loss' : null;
            rootFailure('agent-connection', 'agent-disconnected');
            if (launchClient) { try { sdb.close(launchClient); } catch (e) {} launchClient = null; }
            persist();
            notifyAgent(false);
            if (ROOT_BACKEND === 'tiz0wn') {
                if (state.manualRoot) state.manualRoot.state = 'waiting-for-supervisor';
                rootPhase('waiting-for-tiz0wn');
                persist();
                return;
            }
            scheduleRelaunch();
        }
    });

    startTunnel(function () {
        if (!state.running || !agentServer) return;
        agentServer.start(function (port) {
            if (!state.running) return;
            if (!startHr) startHr = process.hrtime();
            state.agentPort = port;
            try { createManualRootBootstrap(port); }
            catch (bootstrapError) {
                state.manualRoot = {available: false, state: 'preparation-failed', error: 'bootstrap-preparation-failed'};
            }
            if (ROOT_BACKEND === 'tiz0wn') {
                if (!manualRootRuntime) {
                    state.rooting.failure = {stage: 'tiz0wn-bootstrap', code: 'bootstrap-unavailable'};
                    rootPhase('unsupported');
                } else {
                    rootPhase('waiting-for-tiz0wn');
                    persist();
                }
                return;
            }
            relaunch();
        });
    });
}

function scheduleRelaunch() {
    if (!state.running || state.unsupported || ROOT_BACKEND === 'tiz0wn' || relaunchTimer) return;
    rootPhase('retrying');
    relaunchTimer = setTimeout(function () {
        relaunchTimer = null;
        relaunch();
    }, fastRetry() ? FAST_RETRY_MS : retryPolicy.relaunchDelay(launchFailures));
}

function relaunch() {
    if (ROOT_BACKEND === 'tiz0wn' || launching || agentConnected || !agentServer || !state.running || state.unsupported) return;
    launching = true;
    rootPhase('preparing');
    var gen = ++launchGen;

    // kill any previous hanging injection before starting a new one, so two
    // archive-root chains never run at once (they share the staging dir and
    // the single token)
    if (launchClient) { try { sdb.close(launchClient); } catch (e) {} launchClient = null; }

    var stage = 'sdb-handshake';
    rootPhase('sdb-handshake');
    state.preflight = null;
    var entry = { t: Date.now(), phase: 'launch' };
    pushAttempt(entry);
    if (loss) loss.attempts++;
    // How long each stage of this attempt took (shown in status().timing once it connects).
    var times = attemptTimes = {ms: {}, hr: process.hrtime()};
    function lap(name) { times.ms[name] = hrMs(times.hr); times.hr = process.hrtime(); }
    Promise.resolve().then(function () {
        if (!state.running || gen !== launchGen || agentConnected) return;
        return sdb.connect(sdbTarget());
    }).then(function (client) {
        if (!state.running || gen !== launchGen || agentConnected) { if (client) sdb.close(client); return; }
        launchClient = client;
        entry.connect = 'ok';
        lap('handshakeMs');
        stage = 'preflight';
        rootPhase('preflight');
        var runner = createPreflightRunner(client, buildInjection);
        return checkTarget({run: runner}).then(function (assessment) {
            if (!state.running || gen !== launchGen || agentConnected) return null;
            lap('preflightMs');
            state.preflight = assessment;
            if (state.prepared && state.preparedRuntime === assessment.runtime) {
                return {assessment: assessment, signingKeys: null};
            }
            stage = 'key-generation';
            rootPhase('preparing');
            return createSigningKeyPair(runner).then(function (keys) {
                return {assessment: assessment, signingKeys: keys};
            });
        });
    }).then(function (prepared) {
        if (!prepared || !state.running || gen !== launchGen || agentConnected) return;
        var assessment = prepared.assessment;
        stage = 'preparation';
        rootPhase('preparing');
        if (!state.prepared || state.preparedRuntime !== assessment.runtime) {
            state.prepared = false;
            try { prepare(state.agentPort, assessment.runtime, prepared.signingKeys, assessment.hostCommand); } catch (e) {
                state.prepareError = String(e.message || e);
                e.code = 'prepare-failed';
                throw e;
            }
        }
        delete state.prepareError;
        lap('prepareMs');
        try {
            fs.writeFileSync(STAGE + '/' + pkg + '/root-agent.token', secretB64 + '\n', { mode: 384 /* 0o600 */ });
        } catch (e) {
            e.code = 'token-write-failed';
            throw e;
        }
        return launchClient;
    })
        .then(function (client) {
            if (!state.running || gen !== launchGen || agentConnected) {
                sdb.close(client);
                if (gen === launchGen) launching = false;
                return;
            }
            launchClient = client;
            var launchCmd = state.preflight.hostCommand + ' ' + STAGE + '/' + pkg + '/SamsungTvArchiveRoot.dll ' + pkg;
            var injection = buildInjection(launchCmd);
            entry.connect = 'ok';
            rootPhase('launch-command');
            // The launch script returns independently of the agent lifetime.
            // Release this connection on agent connect as an additional safeguard.
            Promise.resolve().then(function () {
                if (!state.running || gen !== launchGen || agentConnected) return;
                return sdb.exec(client, 'shell:0 appinstall tpk ' + injection, { timeout: 60000 });
            }).then(function (out) {
                entry.output = out;
                if (gen === launchGen) { lap('dispatchMs'); times.dispatchHr = times.hr; }
                if (state.running && gen === launchGen && !agentConnected) rootPhase('agent-callback');
            }).catch(function (e) {
                entry.err = String(e.message || e);
                if (state.running && gen === launchGen && !agentConnected) {
                    rootFailure('launch-command', transportCode(e));
                    rootPhase('agent-callback');
                    persist();
                }
            });
            launching = false;
            // if the agent has not connected within 30s, retry — but only if
            // this launch is still the current one (no newer relaunch started)
            setTimeout(function () {
                if (state.running && gen === launchGen && !agentConnected && !launching) {
                    // Keep a more specific error from this launch when available.
                    if (!entry.err) rootFailure('agent-callback', 'agent-timeout');
                    launchFailures++;
                    relaunch();
                }
            }, retryPolicy.callbackWait(launchFailures));
        })
        .catch(function (e) {
            // This attempt is over whatever happened around it. Leaving the flag set when the agent connected
            // meanwhile would make every relaunch after a later disconnect return at once.
            if (gen === launchGen) launching = false;
            if (!state.running || gen !== launchGen || agentConnected) return;
            if (launchClient) sdb.close(launchClient);
            launchClient = null;
            entry.connect = 'fail:' + (e.code || 'error');
            entry.err = String(e.message || e);
            var code = stage === 'sdb-handshake' ? transportCode(e) : e.code || 'preflight-failed';
            rootFailure(stage, code);
            // Inside the fast window (see FAST_RETRY_MS) a refused handshake is not counted, and the same failure again is not logged again.
            var failure = stage + ':' + code, repeat = fastRetry() && failure === lastFailure;
            lastFailure = failure;
            if (!fastRetry()) launchFailures++;
            if (!repeat) persist();
            scheduleRelaunch();
        });
}

// Both files are capped (retry-policy.js): /tmp is RAM and /opt is a flash partition that is often nearly full.
function persist() {
    var line = JSON.stringify(state) + '\n';
    retryPolicy.appendBounded(fs, '/opt/usr/home/owner/share/vetro.jsonl', line);
    retryPolicy.appendBounded(fs, '/tmp/vetro.jsonl', line);
}

function agentExecute(cmd, timeoutMs) {
    if (!agentServer || !agentConnected) {
        var missing = new Error('no root agent connected');
        missing.code = 'no-root-agent';
        return Promise.reject(missing);
    }
    return agentServer.execute(cmd, timeoutMs || 30000);
}

function status() {
    return Object.assign({}, state, { mode: 'tv-integration', agentLog: agentServer ? agentServer.log : [],
        timing: {firstConnect: timing.firstConnect, reconnect: timing.reconnect, losses: timing.losses},
        channel: agentServer ? agentServer.channel : null });
}
// fn(true) when the agent connects, fn(false) when it is lost. The service uses it to restore the remote bridge at once.
function onAgent(fn) { if (typeof fn === 'function') agentListeners.push(fn); }
function stop() {
    state.running = false;
    rootPhase('stopped');
    ++launchGen;
    if (relaunchTimer) clearTimeout(relaunchTimer);
    relaunchTimer = null;
    if (launchClient) sdb.close(launchClient);
    launchClient = null;
    if (agentServer) agentServer.close();
    agentServer = null;
    if (manualRootRuntime) { try { fs.unlinkSync(manualRootRuntime.tokenPath); } catch (e) {} }
    manualRootRuntime = null;
    state.manualRoot = null;
    agentConnected = false;
    if (tunnelRetryTimer) clearTimeout(tunnelRetryTimer);
    tunnelRetryTimer = null;
    if (tunnelServer) tunnelServer.close();
    tunnelServer = null;
    state.sdbTunnel = { listening: false };
    launching = false;
    launchFailures = 0;
    lossHr = null; lastFailure = null; loss = null; attemptTimes = null;
    state.agent = {connected: false};
}
function install(packageId, wgtPath) {
    if (!/^[A-Za-z0-9_.-]{1,128}$/.test(packageId) || !/^\/[A-Za-z0-9_./-]+\.wgt$/.test(wgtPath)) {
        return Promise.reject(new Error('invalid package ID or WGT path'));
    }
    var dispatched = false;
    return sdb.connect(sdbTarget()).then(function (client) {
        dispatched = true;
        return sdb.exec(client, 'shell:0 vd_appinstall ' + packageId + ' ' + wgtPath, {timeout: 120000})
            .finally(function () {sdb.close(client);});
    }).catch(function (error) {
        error.submitted = dispatched ? null : false;
        throw error;
    });
}
function setApplicationsEnabled(appIds, enabled) {
    try {
        var command = enabled ? debloatCommands.enableCommand(appIds) : debloatCommands.disableCommand(appIds);
        return agentExecute(command, 60000);
    } catch (error) { return Promise.reject(error); }
}
module.exports = {start: startAgent, stop: stop, status: status, execute: agentExecute, onAgent: onAgent, retryNow: retryNow,
    sdbAccess: sdbAccess, setSdbAccess: setSdbAccess, install: install, setApplicationsEnabled: setApplicationsEnabled};
