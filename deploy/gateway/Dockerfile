FROM node:24-bookworm-slim AS mock
COPY mock-provider.mjs /mock.mjs

FROM prom/prometheus:v3.10.0 AS prometheus
COPY observability/prometheus.yml /etc/prometheus/prometheus.yml

FROM grafana/grafana:12.4.0 AS grafana
COPY observability/provisioning /etc/grafana/provisioning
COPY observability/dashboard.json /dashboards/toolbridge.json
