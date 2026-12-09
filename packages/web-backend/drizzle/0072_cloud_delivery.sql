CREATE TABLE cloudDelivery (
  userId TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  requestId TEXT NOT NULL,
  inputDigest TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  description TEXT NOT NULL,
  receipt TEXT NOT NULL,
  PRIMARY KEY (userId, requestId)
);
