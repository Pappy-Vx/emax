/** @type {import('next').NextConfig} */
const nextConfig = {
  output: 'standalone',
  env: {
    BASE_API_URL:          process.env.BASE_API_URL,
  },
  async redirects() {
    return [
      {
        source: '/:path*',
        has: [{ type: 'host', value: 'www.emaxerrands.com' }],
        destination: 'https://emaxerrands.com/:path*',
        permanent: true,
      },
    ];
  },
};

export default nextConfig;
