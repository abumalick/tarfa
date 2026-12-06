import { EGRESS_GUEST_ADDRESS, MODEL_GUEST_ADDRESS } from './qemu-args';

const PROXY = `http://${EGRESS_GUEST_ADDRESS}`;
const NO_PROXY = `${MODEL_GUEST_ADDRESS.split(':')[0]},localhost,127.0.0.1`;
const PUBLIC_KEY = /^ssh-ed25519 [A-Za-z0-9+/]+={0,2}( [\w@.-]+)?$/;

export function cloudInit(opts: { sshPubKey: string }): { userData: string; metaData: string } {
  const key = opts.sshPubKey.trim();
  if (!PUBLIC_KEY.test(key)) throw new Error('cloudInit: sshPubKey must be one ssh-ed25519 public key');
  const userData = `#cloud-config
ssh_pwauth: false
disable_root: true
users:
  - name: boxadmin
    shell: /bin/bash
    lock_passwd: true
    sudo: ALL=(ALL) NOPASSWD:ALL
    ssh_authorized_keys:
      - ${key}
apt:
  http_proxy: ${PROXY}
  https_proxy: ${PROXY}
write_files:
  - path: /etc/environment
    append: true
    content: |
      HTTP_PROXY=${PROXY}
      HTTPS_PROXY=${PROXY}
      http_proxy=${PROXY}
      https_proxy=${PROXY}
      NO_PROXY=${NO_PROXY}
      no_proxy=${NO_PROXY}
  - path: /etc/systemd/system/docker.service.d/proxy.conf
    content: |
      [Service]
      Environment="HTTP_PROXY=${PROXY}"
      Environment="HTTPS_PROXY=${PROXY}"
      Environment="NO_PROXY=${NO_PROXY}"
  - path: /etc/systemd/system/box-dropcache.service
    content: |
      [Unit]
      Description=Drop the guest file cache so the host gets the memory back
      [Service]
      Type=oneshot
      ExecStart=/bin/sh -c 'sync; echo 1 > /proc/sys/vm/drop_caches'
  - path: /etc/systemd/system/box-dropcache.timer
    content: |
      [Unit]
      Description=Drop the guest file cache every 5 minutes
      [Timer]
      OnBootSec=5min
      OnUnitActiveSec=5min
      [Install]
      WantedBy=timers.target
package_update: true
packages:
  - docker.io
  - docker-compose-v2
  - git
  - curl
runcmd:
  - systemctl daemon-reload
  - systemctl enable --now box-dropcache.timer
`;
  const metaData = 'instance-id: tarfa-box\nlocal-hostname: box\n';
  return { userData, metaData };
}
