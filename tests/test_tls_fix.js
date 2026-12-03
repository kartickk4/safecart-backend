const mongoose = require('mongoose');

const uri = process.env.MONGODB_URI;

async function testTls() {
  console.log('Testing TLS Fix...');
  try {
    const conn = await mongoose.connect(uri, {
      tls: true,
      serverSelectionTimeoutMS: 5000
    });
    console.log('🎉 SUCCESS! Connected host:', conn.connection.host);
    process.exit(0);
  } catch (err) {
    console.error('TLS Fix Failed:', err.message);
    process.exit(1);
  }
}

testTls();
