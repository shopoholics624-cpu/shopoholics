import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "wp.shopoholics.in",
        pathname: "/**",
      },
      {
        protocol: "https",
        hostname: "www.shopoholics.in",
        pathname: "/**",
      },
      {
        protocol: "https",
        hostname: "shopoholics.in",
        pathname: "/**",
      },
      {
        protocol: "https",
        hostname: "images.unsplash.com",
        pathname: "/**",
      },
      {
        protocol: "https",
        hostname: "cdn.simpleicons.org",
        pathname: "/**",
      },
    ],
  },
  async rewrites() {
    return [
      {
        source: "/wp-content/uploads/:path*",
        destination: "https://wp.shopoholics.in/wp-content/uploads/:path*",
      },
    ];
  },
};

export default nextConfig;
