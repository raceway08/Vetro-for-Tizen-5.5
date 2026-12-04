# Vetro Tiz0wn root backend

This branch adds a Vetro-side backend for an **already installed and persistent
Tiz0wn root agent**. It does not contain or install the Tiz0wn exploit, derive
firmware offsets, patch rootfs, disable UEP, or alter SMACK policy.

## How it works

1. Vetro starts its ordinary web service as the Tizen application user.
2. The Tizen 5.5 adapter starts its existing authenticated root-agent listener
   on loopback and stages a per-start request under
   `/home/owner/share/tmp/sdk_tools/archive-root-<id>/manual-root`.
3. A small supervisor, started from Tiz0wn's existing persistent
   `/opt/usr/share/tvroot/boot` script, watches for that request.
4. Before it launches anything, it rejects symlinks and requires the request
   directory and files to be owned by the configured Vetro service UID. It
   also verifies that the live Vetro PID has the expected UID and SMACK label.
5. The supervisor content-invokes Vetro's generated launcher. The root agent
   connects to Vetro over loopback and must pass the existing HMAC protocol;
   Vetro only marks it connected after it authenticates UID/EUID/GID/EGID 0.

The Tiz0wn HTTP `/cmd` endpoint is not used. The root agent does not expose a
new listener. Vetro's existing SDB tunnel remains a separate feature.

## One-time installation

The TV must already have a working Tiz0wn root agent and its persistent boot
hook. Install this Vetro build and start Vetro once. Check its local
`/status` endpoint (this fork's configured port is 9000):

```powershell
$status = Invoke-RestMethod 'http://TV-IP:9000/status'
$status.rooting | Format-List
$status.manualRoot | Format-List
```

Record `manualRoot.bootstrapPath`, `manualRoot.installPath`,
`manualRoot.serviceUid`, and `manualRoot.serviceSmack`. Do not guess the
UID or SMACK label; use the values returned by this installed service.

From the existing Tiz0wn root command channel (or an already authenticated
root shell), run the installer **by content**. Substitute the exact values
from `/status`:

```sh
BASE='/home/owner/share/tmp/sdk_tools/archive-root-<id>/manual-root'
P="$BASE/install-supervisor.sh"
VETRO_UID='<manualRoot.serviceUid>'
VETRO_SMACK='<manualRoot.serviceSmack>'
/bin/sh -c "$(cat "$P")" vetro-install-supervisor "$BASE" "$VETRO_UID" "$VETRO_SMACK"
```

The installer checks the live service identity, copies a root-owned supervisor
into `/opt/usr/share/tvroot/vetro-bridge`, writes a root-only config, backs up
Tiz0wn's existing `boot` script to `boot.vetro-backup`, and appends one
idempotent content-invoked supervisor start. It also starts the supervisor for
the current boot. It does not write to a firmware partition or
`/etc/profile.d`.

## Verification

Refresh `/status`. Success requires all of these:

- `rooting.backend` is `tiz0wn`;
- `rooting.phase` becomes `connected`;
- `agent.connected` is `true`;
- `agent.uid` and `agent.gid` are both `0`.

A service page loading or an agent PID by itself is not proof of root.

After a cold boot, verify that the Vetro service starts, the supervisor log
shows it dispatched the current request, and the authenticated UID-0 agent
reconnects. This repository change has offline/static coverage only; it has
not been installed or cold-boot-tested on the TU8000.

## Diagnostics and limits

- Supervisor log: `/opt/usr/share/tvroot/vetro-bridge/supervisor.log`.
- Vetro root-agent logs: the `agent-*.log`, `node-*.console`, and
  `worker-*.log` files inside the current `manualRoot` directory.
- The supervisor allows root contexts `System` and
  `System::Privileged`. Other contexts fail closed.
- A firmware-specific SMACK denial on the loopback connection may still block
  the agent. This backend does not guess or automatically add SMACK rules;
  inspect the matching denial before changing policy.
- The default backend is `tiz0wn`. Developers can opt back into the old SDB
  archive route by launching the service with
  `VETRO_ROOT_BACKEND=sdb-archive`.

## Rollback

Stop the supervisor using the PID in
`/opt/usr/share/tvroot/vetro-bridge/supervisor.pid`, then restore the Tiz0wn
boot script backup:

```sh
kill "$(cat /opt/usr/share/tvroot/vetro-bridge/supervisor.pid)" 2>/dev/null || true
cp -p /opt/usr/share/tvroot/boot.vetro-backup /opt/usr/share/tvroot/boot
```

The Tiz0wn root agent and its existing root persistence are left unchanged.
