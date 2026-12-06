export default {
  worker: {
    name: "yundev-portal",
    entrypoint: "./worker/index.js",
    compatibilityDate: "2026-12-04",
    compatibilityFlags: ["nodejs_compat"],
    assets: {
      htmlHandling: "auto-trailing-slash",
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/api/*"],
    },
  },
};
