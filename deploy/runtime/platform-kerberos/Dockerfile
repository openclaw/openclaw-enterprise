FROM debian:bookworm-slim
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends krb5-user coreutils && rm -rf /var/lib/apt/lists/*
COPY --chmod=0555 ticket.sh /usr/local/bin/oce-ticket
USER 1000:1000
ENTRYPOINT ["/usr/local/bin/oce-ticket"]
