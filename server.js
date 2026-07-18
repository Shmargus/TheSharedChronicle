require('dotenv').config();

const { createApp } = require('./src/app');

async function main() {
  const port = Number.parseInt(process.env.PORT || '3000', 10);
  const host = process.env.HOST || '127.0.0.1';
  const { app, store } = await createApp();

  const server = app.listen(port, host, () => {
    console.log(`The Shared Chronicle is ready at http://${host}:${port}`);
    console.log(`Data file: ${store.filePath}`);
    console.log(`Uploads: ${store.uploadDir}`);
  });

  const shutdown = (signal) => {
    console.log(`\n${signal} received; shutting down.`);
    server.close(() => process.exit(0));
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
