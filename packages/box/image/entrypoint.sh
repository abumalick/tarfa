#!/bin/bash
# PID 1 of a box: the nested dockerd, then the agent's tmux session. Runs again on every restart.
set -euo pipefail

# cgroup v2 allows no process in a cgroup that delegates controllers: move ours to a leaf first.
if [ -f /sys/fs/cgroup/cgroup.controllers ]; then
  mkdir -p /sys/fs/cgroup/init
  # One pid per write: cgroup.procs takes a single pid at a time.
  xargs -rn1 </sys/fs/cgroup/cgroup.procs >/sys/fs/cgroup/init/cgroup.procs || :
  sed -e 's/ / +/g' -e 's/^/+/' </sys/fs/cgroup/cgroup.controllers >/sys/fs/cgroup/cgroup.subtree_control
fi

# Left over by a stop, they keep a restarted dockerd from starting.
rm -f /var/run/docker.pid /var/run/docker/containerd/containerd.pid /var/run/docker.sock

# dockerd's proxy settings (HTTP_PROXY, HTTPS_PROXY, NO_PROXY) come from the box's environment.
dockerd --host unix:///var/run/docker.sock >/var/log/dockerd.log 2>&1 &
dockerd_pid=$!
trap 'kill -TERM "$dockerd_pid" 2>/dev/null || true' TERM INT

for _ in $(seq 120); do
  docker version >/dev/null 2>&1 && break
  kill -0 "$dockerd_pid" 2>/dev/null || { cat /var/log/dockerd.log >&2; exit 1; }
  sleep 0.5
done

# The pane outlives claude: a failed start stays visible on attach, and the session is not lost.
if ! runuser -u agent -- tmux -L box has-session -t main 2>/dev/null; then
  runuser -u agent -- tmux -L box new-session -d -s main -c /work \
    'while [ ! -e /work/.box/ready ]; do sleep 1; done; bash -lc "claude --dangerously-skip-permissions"; exec bash -l'
fi

set +e
# A trapped TERM interrupts wait: wait again until dockerd itself has exited.
wait "$dockerd_pid"
status=$?
while kill -0 "$dockerd_pid" 2>/dev/null; do
  wait "$dockerd_pid"
  status=$?
done
exit "$status"
