const { PrismaClient } = require('@prisma/client');

// One client for the whole process. (Tests pass in a fake instead.)
const prisma = new PrismaClient();

module.exports = { prisma };
