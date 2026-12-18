# Vendored code

`hub-api.js` is the client of the [Nimiq Hub](https://github.com/nimiq/hub/tree/master/client)
(Apache-2.0), as no release has `signBridgeLock` and `signBridgeRelease` yet.

- Source: branch `soeren/bridge-requests`, commit `10e6f4b924d6fb5d7b30557716f0fde1c48f52a1`
- Built with `yarn build` in `client/`, from `dist/standalone/HubApi.standalone.es.js`
- SHA-256: `8d2e2a5eb5ce1773c986b8d7701aaa81a28b0caada7fcfd06dd56301d3d2508c`

It contains `@nimiq/rpc` 0.4.1 and `@nimiq/utils` 0.11.7, which are Apache-2.0 as well. The bundler
does not see any of them, so `vite.config.ts` names them in `LICENSES.md`: keep both in step.

Replace it with `@nimiq/hub-api`'s own standalone build once those requests are released.

`hub-api.d.ts` declares the part of this client that `wallets.ts` uses. Its types are those of
`client/PublicRequestTypes.ts` and `client/HubApi.ts` at the same commit, cut down to the fields
used here.
