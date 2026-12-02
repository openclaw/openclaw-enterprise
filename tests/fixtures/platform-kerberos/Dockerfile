FROM debian:bookworm-slim
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends krb5-kdc krb5-admin-server krb5-user python3-gssapi && rm -rf /var/lib/apt/lists/*
COPY --chmod=0555 start.sh service.py /opt/fixture/
ENTRYPOINT ["/opt/fixture/start.sh"]
