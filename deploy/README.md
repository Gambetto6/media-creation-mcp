# Deployment Guide (Production Template)

This directory contains reference templates for deploying `media-creation-mcp` as an isolated single-instance Node.js service behind Nginx HTTPS termination.

## Architecture Constraints

- Runs as a dedicated unprivileged user (`media-creation`), bound exclusively to loopback (`127.0.0.1:18780`).
- Communicates with your OpenAI-compatible media gateway via `MEDIA_API_BASE_URL` without modifying upstream gateway routing, billing, or databases.
- Encrypted state (`vault.json.enc`) and artifacts live under `/var/lib/media-creation-mcp` (`0700` dir, `0600` files) using AES-256-GCM.

## Deployment Checklist

1. **Create dedicated service user & release directory**
   - Install a pinned release under `/opt/media-creation-mcp/releases/<version>/` and point `current` symlink to it.
2. **Provision encrypted vault key**
   - Create `/var/lib/media-creation-mcp` (`0700`, owned by `media-creation`).
   - Generate a 32-byte random base64 key (`openssl rand -base64 32`) into `/etc/media-creation-mcp.env` (`0600`, root-managed) as `MEDIA_MCP_STORAGE_KEY`.
3. **Start systemd service (loopback only)**
   - Adapt `media-creation-mcp.service.example` and verify `/health`, `/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource`, anonymous `401`, and Host header enforcement (`421`).
4. **Configure Nginx reverse proxy**
   - Adapt `nginx-location.conf.example`.
   - Use separate body-size limits for `/upload/` (`141m` with `proxy_request_buffering off`) vs. standard MCP endpoints (`15m`).
   - Set `MEDIA_MCP_MIN_FREE_MB=4096` and `MEDIA_MCP_MAX_ARTIFACT_MB=256` to guard disk usage.
5. **Graceful shutdown & rollback**
   - On `SIGTERM`, the service stops accepting new generation tasks and waits for in-flight writes before exiting.
   - Always preserve the data directory and original `MEDIA_MCP_STORAGE_KEY` across upgrades.
