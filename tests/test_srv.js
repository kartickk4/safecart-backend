const mongoose = require('mongoose');

async function testSrv() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error('MONGODB_URI env var is required');
    process.exit(1);
  }
  console.log('Testing SRV URI from MONGODB_URI env...');
  try {
    const conn = await mongoose.connect(uri, {
      useNewUrlParser: true,
      useUnifiedTopology: true,
      serverSelectionTimeoutMS: 5000
    });
    console.log('SUCCESS SRV Connected:', conn.connection.host);
    process.exit(0);
  } catch (err) {
    console.error('FAILED SRV Error:', err.message);
    process.exit(1);
  }
}

testSrv();
