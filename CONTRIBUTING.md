# Contributing

Issues and pull requests are welcome.

1. `pnpm install` (Node 20 or later)
2. Make your change with a test (`test/`, Vitest; React Native is replaced by `test/mocks/react-native.ts`).
3. Before you push: `pnpm lint` (Biome; `pnpm format` fixes), `pnpm typecheck`, `pnpm test`, `pnpm build`.

Keep the package lean: no runtime dependency beyond the peers, no native code, and nothing that identifies or
fingerprints users. The wire format follows the adnek collector (`POST /api/event`, protocol v1); changes to it start
in the main adnek repository. Method names follow the other adnek SDKs (Flutter, Android, iOS).

By contributing you agree that your contribution is licensed under the MIT licence of this repository.
