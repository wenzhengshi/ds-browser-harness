# Security Policy

DS Browser Harness stores API keys in browser storage. Use it only on trusted local devices.

Please report:

- API key exposure
- cross-origin credential access
- host command execution
- SSRF in search/read endpoints
- Worker or iframe escape
- malicious file or content handling

The local server should remain bound to `127.0.0.1`. Do not expose it to an untrusted network without authentication and TLS.
