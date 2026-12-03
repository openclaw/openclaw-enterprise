FROM docker.io/library/debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS capability
RUN apt-get update --error-on=any && apt-get install -y --no-install-recommends libcap2-bin && rm -rf /var/lib/apt/lists/*
COPY openclaw-observer /tmp/openclaw-observer
RUN setcap cap_net_raw=ep /tmp/openclaw-observer && test "$(getcap /tmp/openclaw-observer)" = "/tmp/openclaw-observer cap_net_raw=ep"

FROM scratch
COPY --from=capability --chmod=0555 /tmp/openclaw-observer /openclaw-observer
USER 65532:65532
ENTRYPOINT ["/openclaw-observer"]
