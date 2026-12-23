module.exports = {
  apps: [
    {
      name: 'juuna-copytrenches',
      script: 'src/index.js',
      cwd: __dirname,
      autorestart: true,
      max_restarts: 20,
      restart_delay: 5000,
      exp_backoff_restart_delay: 200,
      time: true,
      out_file: './logs/copytrade-out.log',
      error_file: './logs/copytrade-error.log',
      merge_logs: true,
      env: {
        NODE_ENV: 'production',
        NODE_OPTIONS: '--dns-result-order=ipv4first',
      },
    },
  ],
};
