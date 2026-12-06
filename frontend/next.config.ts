import type { NextConfig } from 'next';

// The console calls the interlock API directly (it sends CORS headers), so Server-Sent Events
// stream without any proxy buffering. Point it elsewhere with NEXT_PUBLIC_API_URL.
const nextConfig: NextConfig = {
  reactStrictMode: true,
};

export default nextConfig;
