module.exports = {
  apps: [
    {
      name: 'settlx-deal-engine',
      cwd: __dirname,
      script: 'dist/server.js',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_memory_restart: '300M',
      env: {
        NODE_ENV: 'production',
      },
      // Actual secrets/config live in .env (see .env.example) and are loaded via
      // dotenv/config at the top of server.ts — nothing sensitive belongs here.
    },
  ],
};
