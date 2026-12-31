# Software Factory image. Base is the node:22-slim image already local on minis.
FROM docker.io/library/node:22-slim

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

# git, make, ca-certificates + Playwright Chromium (and its ffmpeg for .webm video).
RUN apt-get update \
 && apt-get install -y --no-install-recommends git make ca-certificates \
 && npx --yes playwright@1.66.1 install --with-deps chromium \
 && rm -rf /var/lib/apt/lists/* /root/.npm /tmp/*

# Layer 7: Bombadil v0.9.0 binary (~21 MB), reuses Playwright Chromium above.
RUN node -e 'const fs=require("node:fs"); (async()=>{ const r=await fetch("https://github.com/antithesishq/bombadil/releases/download/v0.9.0/bombadil-x86_64-linux"); if(!r.ok) throw new Error("HTTP "+r.status); fs.writeFileSync("/usr/local/bin/bombadil", Buffer.from(await r.arrayBuffer())); fs.chmodSync("/usr/local/bin/bombadil", 0o755); })();'

# Non-root. compose runs with userns keep-id, so uid 1000 here is the host user
# and can write the mounted repo, while the host home stays invisible.
# Upgrade npm to v12 so npm ci installs optional platform bindings (e.g. rolldown) cleanly.
RUN npm install -g npm@12 && rm -rf /root/.npm

USER node
WORKDIR /work
ENV npm_config_cache=/tmp/npm-cache
CMD ["sleep", "infinity"]
