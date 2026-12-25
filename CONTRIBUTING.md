# Contributing to RLCD Deck

Thank you for your interest in contributing to **RLCD Deck**!

## Development Setup

### Companion (Windows / Node.js >= 22)

```powershell
cd companion
npm ci
npm run typecheck
npm test
npm run build
```

### Firmware (ESP-IDF 6.1 / ESP32-S3)

```powershell
cd firmware
idf.py set-target esp32s3
idf.py build
```

## Guidelines

1. **Keep changes focused**: open small, well-scoped pull requests with a clear summary of motivation and verification steps.
2. **Verify locally before submitting**:
   - Companion changes must pass `npm run typecheck`, `npm test`, and `npm run build`.
   - Firmware changes must compile cleanly under ESP-IDF 6.1 (`idf.py build`).
3. **Privacy & secrets hygiene**: never commit real API keys, tokens, personal user paths, device MAC IDs, `backups/`, `captures/`, or `companion/var/` data.
4. **License & IP compliance**: all original contributions are submitted under the [Apache License 2.0](LICENSE). Do not introduce third-party proprietary artwork, trademarked silhouettes, or license-incompatible code.
5. **Custom expressions & skins**: see [firmware/components/bot_emotion/README.md](firmware/components/bot_emotion/README.md) for adding new skins or procedural geometry packs.
