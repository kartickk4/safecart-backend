const mongoose = require('mongoose');

const uris = [
  process.env.MONGODB_URI
].filter(Boolean);

async function testAll() {
  for (let i = 0; i < uris.length; i++) {
    console.log(`\nTesting URI variation #${i+1}...`);
    try {
      const conn = await mongoose.connect(uris[i], {
        useNewUrlParser: true,
        useUnifiedTopology: true,
        serverSelectionTimeoutMS: 4000
      });
      console.log(`SUCCESS on variation #${i+1}! Connected to: ${conn.connection.host}`);
      await mongoose.disconnect();
      return uris[i];
    } catch (e) {
      console.log(`FAILED variation #${i+1}: ${e.message}`);
    }
  }
}

testAll();
