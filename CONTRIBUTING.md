# Contributing

This repository is private. Contributions open when it turns public at the first stable release.

- Run `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm test` and `npm run test:scripts` before a commit. The husky hooks run lint-staged and the commit message check.
- Use Conventional Commit subjects.
- Every new `.ts` file starts with the BSL 1.1 header. `npx eslint --fix` adds it.
