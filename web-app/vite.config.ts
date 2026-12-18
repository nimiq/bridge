import vue from "@vitejs/plugin-vue";
import { defineConfig, type Plugin } from "vite-plus";

const LICENSES = "LICENSES.md";

/** Vite names the packages it bundles. The Hub's client is vendored, so it is named here. */
const VENDORED = `
## @nimiq/hub-api - 1.17.0, with @nimiq/rpc - 0.4.1 and @nimiq/utils - 0.11.7 (Apache-2.0)

Copyright 2018 Nimiq

Licensed under the Apache License, Version 2.0, whose text is at /static/Apache-2.0.txt. Built from
https://github.com/nimiq/hub, commit 10e6f4b924d6fb5d7b30557716f0fde1c48f52a1.
`;

const vendoredLicenses: Plugin = {
  name: "vendored-licenses",
  generateBundle: {
    order: "post",
    handler(_options, bundle) {
      const file = bundle[LICENSES];
      if (file?.type !== "asset") return this.error(`There is no ${LICENSES} to add to.`);
      file.source = `${String(file.source)}${VENDORED}`;
    },
  },
};

/**
 * The server has the page at the root and at the name of each bridge, "/polygon-amoy/", where the
 * page reads which bridge it is on. So has `pnpm dev`, which would have it only below `base`.
 */
const pageAtBridges: Plugin = {
  name: "page-at-bridges",
  apply: "serve",
  configureServer(server) {
    server.middlewares.use((request, _response, next) => {
      if (/^\/(?:[a-z-]+\/)?(?:\?.*)?$/.test(request.url ?? "")) request.url = "/static/index.html";
      next();
    });
  },
};

export default defineConfig({
  root: "frontend",
  base: "/static/",
  plugins: [vue(), vendoredLicenses, pageAtBridges],
  build: {
    outDir: "../src/bridge_web_app/static",
    emptyOutDir: true,
    assetsInlineLimit: 0, // the Content-Security-Policy allows no fonts from data URLs
    license: { fileName: LICENSES },
  },
  server: { proxy: { "/api": "http://127.0.0.1:8090" } },
  test: { root: ".", include: ["tests/js/**/*.test.ts"] },
  fmt: {
    printWidth: 100,
    ignorePatterns: ["frontend/src/vendor/**", "pnpm-lock.yaml", "*.md", "pyproject.toml"],
  },
  lint: {
    ignorePatterns: ["frontend/src/vendor/**"],
    options: { typeAware: true, typeCheck: true, denyWarnings: true },
  },
});
