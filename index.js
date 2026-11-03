require('dotenv').config();

// Refuse to start with a weak or missing secret.
const { secret } = require('./src/lib/tokens');
secret();
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');

const { prisma } = require('./src/lib/prisma');
const { createApp } = require('./src/app');

const port = Number(process.env.PORT || 3001);
createApp({ prisma }).listen(port, () => console.log(`Farm Flow API listening on port ${port}`));
