# EVtivity Local Controller

Private repository. Do not share its code, images or documents outside EVtivity until the first stable release, when it turns public under the Business Source License 1.1.

The EVtivity Local Controller is an OCPP Local Controller for EV charging sites. It runs as one container on a site gateway between the charging stations and the EVtivity CSMS. It relays OCPP 1.6, 2.0.1 and 2.1 traffic, keeps charging and local power sharing working while the CSMS is unreachable, and queues transaction data until the CSMS is back.

Status: controller core (plan Phase 2) built: the encrypted store, the device model and own connection, the TLS station server, the relay with profile 2 and 3 members, and the container image. Phase 3 adds the server certificate the CSMS signs (requested, installed and renewed by the controller). Offline operation and local load balancing come in later phases; until then the modules for them are stubs.

## Requirements

- Node.js 26.15.0 or later on the 26 line (`.nvmrc`)
- npm 11
- To install the shared `@evtivity/*` packages from GitHub Packages: a GitHub personal access token (classic) with `read:packages` in `NODE_AUTH_TOKEN`. The `.npmrc` reads it from the environment. Never commit a token.

## Commands

```bash
npm install --no-audit --no-fund --loglevel=error
npm run dev           # tsx watch src/main.ts (needs LC_BOOTSTRAP_FILE)
npm run typecheck     # TypeScript 7.0.2
npm run lint          # ESLint with typescript-eslint on the TypeScript 6 API
npm run format:check  # Prettier
npm test              # Vitest unit tests, source guards and the requirement list check
npm run test:integration -- test/integration/<file>.test.ts
npm run test:load     # store load test
npm run test:scripts  # Shell script tests
```

## License

Business Source License 1.1. See [LICENSE](LICENSE).
