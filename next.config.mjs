/** @type {import("next").NextConfig} */
const nextConfig = {
  // The production box is a 2 GB container. `refresh-hcai.sh` there builds into
  // a side directory so a failed build can never overwrite the live .next.
  distDir: process.env.HCAI_DIST_DIR || ".next",
  experimental: {
    // Set by `next upgrade --agent=security`: keeps the security-only upgrade
    // lane selected for later upgrade prompts.
    agentUpgrade: "security",
    // That box reports 92 CPUs on 2 GB of RAM, so the default worker pools
    // (sized from os.cpus()) are OOM-killed before the build finishes.
    cpus: 1,
    // Next's documented lever for a smaller webpack peak, at a small
    // compile-time cost.
    webpackMemoryOptimizations: true,
  },
  // The AI SDK and its provider pull a large dependency graph into the route
  // bundle. Bundling them pushed the 2 GB production build into SIGKILL; kept
  // external, the route chunk drops from ~454 KB to ~20 KB and they are
  // required from node_modules at runtime (they are production deps).
  serverExternalPackages: ["ai", "@openrouter/ai-sdk-provider"],
  productionBrowserSourceMaps: false,
  // Prerender source maps are materialised in memory for every page; the build
  // dies at "Generating static pages" without this off.
  enablePrerenderSourceMaps: false,
};

export default nextConfig;
