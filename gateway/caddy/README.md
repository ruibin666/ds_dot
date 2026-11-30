# Gateway HTTPS Proxy

Start the Gateway's password listener, then point Caddy at it:

```sh
ds-dot gateway --port 3090 --proxy 3091
DS_DOT_DOMAIN=agent.example.com DS_DOT_GATEWAY_UPSTREAM=127.0.0.1:3091 caddy run --config gateway/caddy/Caddyfile
```

Set the administrator password first via `ds-dot account passwd`. The password listener stays on loopback while Caddy terminates HTTPS and forwards `/api/v1/*` and `/health/live`. Local-only endpoints (`/api/v1/login/local`, `/health/ready`) and unknown paths return `404` at the edge.

| Variable | Default | Purpose |
| --- | --- | --- |
| `DS_DOT_DOMAIN` | `gateway.example.invalid` | Certificate hostname |
| `DS_DOT_HTTPS_PORT` | `443` | HTTPS listener port |
| `DS_DOT_BIND` | `0.0.0.0` | Edge bind address |
| `DS_DOT_GATEWAY_UPSTREAM` | `127.0.0.1:3091` | Gateway password listener (never the local login listener) |
