module.exports = {
  apps: [
    {
      name: 'wa-api',
      script: './backend/server.js',
      cwd: './',
      node_args: '--expose-gc --max-old-space-size=1024',
      instances: 1,
      autorestart: true,
      exp_backoff_restart_delay: 1000, // A-9: processes exit on uncaught exceptions; back off on crash loops
      watch: false,
      max_memory_restart: '600M',
      env: {
        NODE_ENV: 'production',
        PORT: 3001
      },
      error_file: './logs/api-error.log',
      out_file: './logs/api-out.log',
      merge_logs: true,
      time: true
    },
    {
      name: 'wa-service',
      script: './backend/whatsapp-service.js',
      cwd: './',
      node_args: '--expose-gc --max-old-space-size=1024',
      instances: 1,
      autorestart: true,
      exp_backoff_restart_delay: 1000, // A-9: processes exit on uncaught exceptions; back off on crash loops
      watch: false,
      max_memory_restart: '800M',
      env: {
        NODE_ENV: 'production'
      },
      error_file: './logs/wa-error.log',
      out_file: './logs/wa-out.log',
      merge_logs: true,
      time: true
    },
    {
      name: 'wa-watchdog',
      script: './backend/resource-watchdog.js',
      cwd: './',
      instances: 1,
      autorestart: true,
      exp_backoff_restart_delay: 1000, // A-9: processes exit on uncaught exceptions; back off on crash loops
      watch: false,
      env: {
        NODE_ENV: 'production'
      },
      error_file: './logs/watchdog-error.log',
      out_file: './logs/watchdog-out.log',
      merge_logs: true,
      time: true
    }
  ]
};

