FROM python:3.12-alpine

# zstd is used by remote_collect.py when optional host self-collection reads compressed .zst/.zstd logs
RUN apk add --no-cache zstd

WORKDIR /app

COPY server/hub.py /app/hub.py
COPY server/hub_admin.html /app/hub_admin.html
COPY server/remote_collect.py /app/remote_collect.py
COPY hub/docker-entrypoint.sh /app/docker-entrypoint.sh

RUN chmod 755 /app/hub.py /app/docker-entrypoint.sh && mkdir -p /data

VOLUME ["/data"]
EXPOSE 4850

ENTRYPOINT ["/app/docker-entrypoint.sh"]
