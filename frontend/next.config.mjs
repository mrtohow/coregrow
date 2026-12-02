/** @type {import('next').NextConfig} */
const nextConfig = {
  output: "standalone",
  // the desktop app is built into its own folder so it never disturbs the dev server's .next
  distDir: process.env.NEXT_DIST_DIR || ".next",
  reactStrictMode: true,
  poweredByHeader: false,
  async headers() {
    return [{ source: "/(.*)", headers: [
      { key: "X-Frame-Options", value: "DENY" },
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "Referrer-Policy", value: "same-origin" },
    ]}];
  },
};
export default nextConfig;
