import { createMDX } from "fumadocs-mdx/next";

const withMDX = createMDX();

/** @type {import('next').NextConfig} */
const config = {
  reactStrictMode: true,
  output: "export",
  images: {
    unoptimized: true,
  },
  experimental: {
    // don't write the managed upgrade block into AGENTS.md on `next dev`
    agentUpgrade: false,
  },
};

export default withMDX(config);
