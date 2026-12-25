# Security Policy

## Reporting a Vulnerability

`rlcd-deck` runs a local loopback web console (`127.0.0.1`), hosts managed PTY terminal sessions, stores optional third-party API credentials in Windows Credential Manager, and parses binary frames over USB-Serial/JTAG.

If you discover a security vulnerability, **please do not open a public GitHub issue**. Instead, report it privately via one of the following channels:

- **GitHub Private Vulnerability Reporting**: use the **Security → Advisories → Report a vulnerability** button on this repository.
- **Email**: contact the maintainer via the repository profile email with subject prefix `[SECURITY][rlcd-deck]`.

Please include:
1. Affected component (`firmware/` or `companion/`) and version/commit.
2. Clear reproduction steps or proof-of-concept input.
3. Expected security impact.

We aim to acknowledge reports within 5 business days and coordinate a fix before public disclosure.

## Security Boundaries

- The local companion HTTP/WebSocket console binds strictly to `127.0.0.1`, requires bootstrap token authentication, validates `Host`/`Origin` headers against CSRF, and never echoes stored API keys.
- Third-party API keys (MOSS, DeepSeek, custom balance tokens) stay on the PC inside Windows Credential Manager and are stripped from managed child terminal environments.
- Firmware runs pure USB-Serial/JTAG + offline mode with no Wi-Fi credentials or cloud secrets stored on flash.
