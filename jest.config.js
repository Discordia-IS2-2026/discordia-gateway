module.exports = {
  preset: "ts-jest",
  testEnvironment: "node",
  setupFiles: ["<rootDir>/test/env.setup.ts"],
  collectCoverageFrom: ["src/**/*.ts"],
  coverageReporters: ["text", "json-summary", "lcov"],
};
