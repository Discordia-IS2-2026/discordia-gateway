process.env.JWT_SECRET = "test-secret";
process.env.REDIS_URL = process.env.GATEWAY_ISOLATED_REDIS === "1"
  ? process.env.GATEWAY_TEST_REDIS_URL
  : "redis://localhost:6379";
process.env.USERS_SERVICE_URL = "http://localhost:34567";
process.env.MEDIA_SERVICE_URL = "http://localhost:34568";
process.env.SERVERS_SERVICE_URL = "http://localhost:34569";
process.env.MESSAGING_SERVICE_URL = "http://localhost:34570";
process.env.NOTIFICATIONS_SERVICE_URL = "http://localhost:34572";
process.env.VOICE_SERVICE_URL = "http://localhost:34574";
process.env.PRESENCE_SERVICE_URL = "http://localhost:34575";
process.env.BILLING_SERVICE_URL = "http://localhost:34576";
process.env.MUSIC_SERVICE_URL = "http://localhost:34577";
process.env.INTERNAL_SERVICE_TOKEN = "test-internal-token";
