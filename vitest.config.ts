import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "node",
          include: ["packages/*/test/**/*.test.ts", "apps/cli/test/**/*.test.ts", "apps/desktop/test/**/*.test.ts"],
          pool: "forks",
        },
      },
      // React components in jsdom, with the web app's own Vite config.
      "apps/web/vitest.config.ts",
    ],
  },
});
