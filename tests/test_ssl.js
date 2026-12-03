const mongoose = require('mongoose');

const testUris = [
  process.env.MONGODB_URI
].filter(Boolean);

async function runSslTests() {
  for (let i = 0; i < testUris.length; i++) {
    console.log(`\nTesting SSL URI Option #${i+1}...`);
    try {
      const conn = await mongoose.connect(testUris[i], {
        useNewUrlParser: true,
        useUnifiedTopology: true,
        serverSelectionTimeoutMS: 5000
      });
      console.log(`🎉 SUCCESS ON OPTION #${i+1}! Connected host: ${conn.connection.host}`);
      await mongoose.disconnect();
      return testUris[i];
    } catch (e) {
      console.log(`Option #${i+1} Failed: ${e.message}`);
    }
  }
}

runSslTests();
