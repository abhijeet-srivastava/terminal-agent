FROM oven/bun:1.4.5-debian

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ripgrep ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir /work && chown bun:bun /work

# Owned by root, so the model's commands can't change the tool server.
COPY server.js /opt/agent/server.js

USER bun
WORKDIR /work
CMD ["sleep", "infinity"]
