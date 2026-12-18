import type { NextConfig } from "next";

const isProduction = process.env.NODE_ENV === "production";

const contentSecurityPolicy = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isProduction ? "" : " 'unsafe-eval'"} https://checkout.razorpay.com https://*.razorpay.com https://va.vercel-scripts.com https://vercel.live`,
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "img-src 'self' data: blob: https://wp.shopoholics.in https://www.shopoholics.in https://shopoholics.in https://images.unsplash.com https://cdn.simpleicons.org https://*.razorpay.com https://vercel.com https://*.vercel.app",
  "font-src 'self' data: https://fonts.gstatic.com",
  "connect-src 'self' https://wp.shopoholics.in https://api.razorpay.com https://lumberjack.razorpay.com https://checkout.razorpay.com https://*.razorpay.com https://vitals.vercel-insights.com https://va.vercel-scripts.com https://vercel.live wss://ws-us3.pusher.com",
  "frame-src 'self' https://api.razorpay.com https://checkout.razorpay.com https://*.razorpay.com https://maps.google.com https://www.google.com https://vercel.live",
  "media-src 'self' data: blob: https://wp.shopoholics.in",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self' https://api.razorpay.com https://checkout.razorpay.com https://*.razorpay.com",
  "frame-ancestors 'self'",
  ...(isProduction ? ["upgrade-insecure-requests"] : []),
].join("; ");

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
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          {
            key: "Strict-Transport-Security",
            value: "max-age=63072000; includeSubDomains; preload",
          },
          {
            key: "X-Content-Type-Options",
            value: "nosniff",
          },
          {
            key: "X-Frame-Options",
            value: "SAMEORIGIN",
          },
          {
            key: "Referrer-Policy",
            value: "strict-origin-when-cross-origin",
          },
          {
            key: "Permissions-Policy",
            value:
              'camera=(), microphone=(), geolocation=(), browsing-topics=(), usb=(), payment=(self "https://checkout.razorpay.com" "https://api.razorpay.com")',
          },
          {
            key: "Content-Security-Policy",
            value: contentSecurityPolicy,
          },
        ],
      },
    ];
  },
};

export default nextConfig;
