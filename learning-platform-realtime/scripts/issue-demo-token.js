const jwt = require("jsonwebtoken");
const { TOKEN_AUDIENCE, TOKEN_ISSUER } = require("../src/realtime-server");

const userId = process.argv[2] || "student-demo";
if (!["student-demo", "student-second", "instructor-demo"].includes(userId)) {
  throw new Error("Choose student-demo, student-second, or instructor-demo");
}
const secret = process.env.JWT_SECRET;
if (typeof secret !== "string" || Buffer.byteLength(secret, "utf8") < 32) {
  throw new Error("Set JWT_SECRET to the same random secret as the realtime server");
}

process.stdout.write(jwt.sign(
  { sub: userId },
  secret,
  {
    algorithm: "HS256",
    audience: TOKEN_AUDIENCE,
    expiresIn: "15m",
    issuer: TOKEN_ISSUER,
  },
));
