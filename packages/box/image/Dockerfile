# The box image: no secret goes in here. The proxy reaches RUN steps as predefined build args only.
FROM node:24-bookworm-slim AS node
FROM ghcr.io/astral-sh/uv:latest AS uv

FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive \
    PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      docker.io docker-compose-v2 iptables git gh tmux curl ca-certificates python3 python3-venv less procps \
 && rm -rf /var/lib/apt/lists/*

COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
 && ln -s ../lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack
COPY --from=uv /uv /uvx /usr/local/bin/

# uid 1000 belongs to the base image's `ubuntu` user.
RUN userdel -r ubuntu \
 && useradd -m -u 1000 -s /bin/bash -G docker agent \
 && mkdir -p /work /opt/ms-playwright \
 && chown agent:agent /work /opt/ms-playwright

RUN npx -y playwright@latest install-deps chromium && rm -rf /var/lib/apt/lists/* /root/.npm

USER agent
RUN npx -y playwright@latest install chromium && rm -rf /home/agent/.npm
RUN curl -fsSL https://claude.ai/install.sh | bash
USER root
# Onboarding done, /work trusted and the placeholder key approved: no first-run prompt, and no
# connectivity check against api.anthropic.com, which the egress proxy refuses.
COPY --chown=agent:agent claude.json /home/agent/.claude.json

COPY entrypoint.sh /usr/local/bin/box-entrypoint
# Boxes reach no SSH port: their ssh asks the host to run the command under a grant (grant/grant.ts).
COPY grant-ssh.cjs /usr/local/bin/ssh
RUN chmod 755 /usr/local/bin/box-entrypoint /usr/local/bin/ssh

# Overlay on overlay does not work: the nested Docker keeps its data on a volume.
VOLUME /var/lib/docker
WORKDIR /work
ENTRYPOINT ["/usr/local/bin/box-entrypoint"]
