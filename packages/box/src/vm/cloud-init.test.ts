import { describe, expect, it } from 'vitest';
import { cloudInit } from './cloud-init';

const key = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeKeyForTests box';

describe('cloudInit', () => {
  const { userData, metaData } = cloudInit({ sshPubKey: key });

  it('is a cloud-config with an instance id', () => {
    expect(userData.startsWith('#cloud-config\n')).toBe(true);
    expect(metaData).toMatch(/^instance-id: \S+$/m);
    expect(metaData).toMatch(/^local-hostname: \S+$/m);
  });

  it('holds no API key', () => {
    expect(userData).not.toMatch(/sk-ant-/);
    expect(metaData).not.toMatch(/sk-ant-/);
  });

  it('creates boxadmin with key-only login and sudo', () => {
    expect(userData).toContain('name: boxadmin');
    expect(userData).toContain(key);
    expect(userData).toContain('sudo: ALL=(ALL) NOPASSWD:ALL');
    expect(userData).toContain('ssh_pwauth: false');
    expect(userData).toContain('lock_passwd: true');
  });

  it('sets the proxy in /etc/environment, apt and the Docker daemon', () => {
    expect(userData).toContain('path: /etc/environment');
    for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) {
      expect(userData).toContain(`${name}=http://10.0.2.100:3128`);
    }
    expect(userData).toContain('NO_PROXY=10.0.2.101,localhost,127.0.0.1,::1');
    expect(userData).toContain('no_proxy=10.0.2.101,localhost,127.0.0.1,::1');
    expect(userData).toContain('Environment="NO_PROXY=10.0.2.101,localhost,127.0.0.1,::1"');
    expect(userData).toMatch(/apt:\n\s+http_proxy: http:\/\/10\.0\.2\.100:3128\n\s+https_proxy: http:\/\/10\.0\.2\.100:3128/);
    expect(userData).toContain('path: /etc/systemd/system/docker.service.d/proxy.conf');
    expect(userData).toContain('Environment="HTTP_PROXY=http://10.0.2.100:3128"');
    expect(userData).toContain('Environment="HTTPS_PROXY=http://10.0.2.100:3128"');
  });

  it('installs Docker, Compose, git and curl', () => {
    expect(userData).toMatch(/packages:\n\s+- docker\.io\n\s+- docker-compose-v2\n\s+- git\n\s+- curl\n/);
  });

  it('drops the guest file cache every 5 minutes', () => {
    expect(userData).toContain('path: /etc/systemd/system/box-dropcache.timer');
    expect(userData).toContain('OnUnitActiveSec=5min');
    expect(userData).toContain("sync; echo 1 > /proc/sys/vm/drop_caches");
    expect(userData).toContain('systemctl enable --now box-dropcache.timer');
  });

  it('refuses a key that could break out of its YAML line', () => {
    expect(() => cloudInit({ sshPubKey: `${key}\nruncmd: [reboot]` })).toThrow(/public key/);
    expect(() => cloudInit({ sshPubKey: 'not a key' })).toThrow(/public key/);
  });
});
