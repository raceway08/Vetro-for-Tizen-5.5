# Tiz0wn queue adapter

This directory documents Vetro's connection to an **already-installed and
already-running** [Tiz0wn Vetro bridge](https://github.com/itsjustdeepred/tiz0wn-vetro-bridge).
The bridge is the root job agent. Its /opt/usr/share/tvroot service, boot
hook and queue stay on the TV; this repository contains only Vetro's client
adapter.

## How Vetro communicates with the existing agent

The adapter uses the bridge's file queue directly:

- Submit a uniquely named \`*.sh.tmp\` file in
  \`/opt/usr/share/tvroot/cmd/in\`, then rename it to \`*.sh\`.
- The existing root agent moves and executes the job.
- Wait for its \`cmd/out/<name>.done\` completion marker. The marker is empty;
  completion is indicated by the file's existence.
- Read and parse \`cmd/out/<name>.txt\`, then remove the completed result files.
- Before declaring root connected, Vetro submits \`id\` and requires output
  confirming \`uid=0\`.

Vetro does **not** use the bridge's optional \`httpd.js\` or port 9090. That
HTTP server has no authentication and exposes root command execution on the
network. Vetro also does not carry the bridge's agent, root setup, boot hook,
HTTP server, \`repatch.sh\`, or deployment scripts.

## Requirements

The bridge must already be running and its queue must be accessible to the
Vetro service user.

The bridge's \`cmd/out/*.txt\` results must be readable by the Vetro service.
The bridge project documents output files initially created with mode \`0600\`
and a requirement to make completed output readable to the Vetro UID. If
Vetro \`/status\` reports \`bridge-output-unreadable\`, check the permissions on
completed files in \`/opt/usr/share/tvroot/cmd/out\`. The Vetro adapter does not
silently modify the bridge's agent or its permissions.

The bridge's input queue is writable by any local process allowed by its
existing directory permissions. This is an existing property of the bridge,
not something Vetro introduces. Keep the TV and its installed apps on a
trusted network and do not enable the unauthenticated HTTP server.

## Verification

After installing this Vetro build and starting the app, check:

- \`rooting.backend\` is \`tiz0wn\`;
- \`rooting.phase\` becomes \`connected\`;
- \`agent.connected\` is \`true\`;
- \`agent.uid\` is \`0\`.

A PID file or a reachable dashboard alone does not establish root. Vetro
runs a real \`id\` job through the bridge queue before reporting the agent as
connected. If the queue is unavailable, Vetro reports a waiting state and
retries periodically; opening the TV screen or selecting **Check again**
also retries the check.

This adapter has offline queue fixtures. It has not been cold-boot-tested
on the UN50TU8000FXZA. It does not install Tiz0wn or change firmware, boot
hooks, UEP or SMACK policy.
