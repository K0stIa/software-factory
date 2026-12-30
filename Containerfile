# Software Factory image. Base is the node:22-slim image already local on minis.
FROM docker.io/library/node:22-slim

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

# git, make, ca-certificates + Playwright Chromium (and its ffmpeg for .webm video).
RUN apt-get update \
 && apt-get install -y --no-install-recommends git make ca-certificates \
 && npx --yes playwright@1.66.1 install --with-deps chromium \
 && rm -rf /var/lib/apt/lists/* /root/.npm /tmp/*

# Non-root. compose runs with userns keep-id, so uid 1000 here is the host user
# and can write the mounted repo, while the host home stays invisible.
USER node
WORKDIR /work
ENV npm_config_cache=/tmp/npm-cache
CMD ["sleep", "infinity"]
