---
title: "Internal API Reference"
created: 2025-01-29
updated: 2026-12-29
tags: [api, internal]
status: current
---

# Internal API Reference

> Related: [[endpoints|API Endpoints]], [[design|API Design]]

One endpoint is internal. It needs no API key and answers only a caller on the same computer.

## GET /api/v2/_internal/health

```json
{ "status": "healthy", "service": "omni-api", "pid": 12345, "memory": { "rss": 123456789 } }
```

`memory` is what `process.memoryUsage()` returns, in bytes.

The address of the connection itself decides (`127.0.0.0/8`, `::1` and their IPv4-mapped form). A request that
carries `X-Forwarded-For`, `X-Real-IP` or `Forwarded` is refused, so a reverse proxy on the same computer that adds
one of them does not open this endpoint to others. Everybody else gets 403.
