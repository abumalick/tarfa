# Sysbox: the boxes' container runtime

Boxes run under [Sysbox CE](https://github.com/nestybox/sysbox) (`--runtime sysbox-runc`), not
`--privileged`. A privileged container is root in the VM: through `/proc/sys/kernel/core_pattern` it
runs any command as the VM's root, which reaches the VM's Docker socket, every other box's files, and
its own cgroup's `memory.max`. Under Sysbox, root in a box is an unprivileged uid in the VM (a user
namespace), `/proc` and `/sys` are virtualised, and no VM device is visible; the box's own Docker,
`--privileged` nested containers included, still works.

`runtime: 'privileged'` is kept in `containerArgs` for comparison only; `BOX_DEFAULTS.runtime` is
`'sysbox'`.

## Install

`vmUp` installs it after cloud-init (`ensureSysbox` in `src/vm/vm.ts`):

1. Skip when `dpkg-query` shows `sysbox-ce` `install ok installed` at `SYSBOX_VERSION`.
2. Refuse while any container exists in the VM (below).
3. On the host, download `SYSBOX_DEB_URL` (GitHub releases: `github.com`, redirected to
   `release-assets.githubusercontent.com`) into the state directory, HTTPS only, and keep it only if
   its SHA-256 equals `SYSBOX_DEB_SHA256`.
4. Hash the cached `.deb` again, then pipe the `.deb` to the guest over SSH and `apt-get install -y` it. Its dependencies (`jq`, `fuse`,
   `rsync`, …) come from the Ubuntu archive through the egress proxy. Then check that Docker lists
   the `sysbox-runc` runtime.

The VM never reaches GitHub, so nothing is added to the egress allowlist. To bump Sysbox, change
`SYSBOX_VERSION` and `SYSBOX_DEB_SHA256` together (the digest is on the release's asset).

The installer restarts Docker and **refuses while any container exists** (`docker ps -a`), leaving
the package half-configured, so `vmUp` checks first and names the fix. On a VM that already has
boxes, remove them (`pnpm box rm <name>`), then run `pnpm box vm up` again; it also retries a
half-configured package. A fresh VM has no
containers, so the first `vm up` installs it in about a minute together with cloud-init.

## Checks (Sysbox CE 0.7.2, Ubuntu 24.04 guest, kernel 6.8)

Run as root inside a box (`sudo docker exec -i box-<name> bash -s`), against a Sysbox box and a
privileged one:

| Check | Sysbox | Privileged |
|---|---|---|
| `uid_map` | `0 165536 65536` | `0 0 4294967295` |
| VM block devices in `/dev`, `mknod` of `vda1` | none; `mknod`: EPERM | `vda`, `vda1`, … present |
| write `/proc/sys/kernel/core_pattern` | EACCES | written: a crash then ran a script as the VM's root, which listed the VM's containers, read another box's file and set its own `memory.max` to `max` |
| `/proc/*/root` | only the box's own processes | the same (private PID namespace) |
| `echo 99G > /sys/fs/cgroup/memory.max` | EACCES | EPERM (the escape above gets round it) |
| bomb in a child cgroup with `memory.max=max` | killed at the box's cap (box `memory.events.local` oom 0 → 1) | the same |
| nested `docker run --privileged` | uid-mapped, no devices, `core_pattern` EACCES | full VM root again |
| live test (`TARFA_BOX_LIVE=1`, Postgres + nginx per box, bomb at box A's cap, tmux kept) | 4/4 | 4/4 |
| `vm down` / `vm up` with a nested Postgres, a named volume and `/work` files | all back, tmux session too | (not rerun) |

Not changed by the runtime: every box sits on the VM's default bridge, so a box reaches another
box's published ports and the VM's sshd (`172.17.0.1:22`), and the host proxies see one source for
all boxes. All Sysbox boxes share one uid range in the VM (`165536`, 65536 ids).
