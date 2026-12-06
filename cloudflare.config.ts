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
    env: {
      DB: { type: "d1", id: "9979dac0-442e-45b6-805d-4cc90416ce16", name: "yundev-db" },
      AVATARS_BUCKET: { type: "r2", name: "yundev-avatars" },
      RL_AUTH: { type: "rate-limit", namespace: "1001", simple: { limit: 30, period: 60 } },
      RL_API: { type: "rate-limit", namespace: "1002", simple: { limit: 120, period: 60 } },
      EMAIL: { type: "send-email" },
      AVATARS_PUBLIC_URL: { type: "text", value: "https://avatars.yundev.space" },
      AUTH_BACKEND: { type: "text", value: "cloudflare" },
      CLOUD_SAVE_ENABLED: { type: "text", value: "true" },
      IVF_DUE_DATE_SYNC_ENABLED: { type: "text", value: "true" },
      EMAIL_FROM: { type: "text", value: "no-reply@mail.yundev.space" },
    },
  },
};
