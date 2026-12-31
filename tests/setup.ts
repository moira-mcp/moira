/**
 * Jest Setup - Global Test Helpers Registration
 * Registers test utilities as global functions (no imports needed)
 *
 * NOTE: .env.local is loaded by test runner scripts before Jest starts
 */

import { TEST_USER_ID, TEST_WORKFLOWS_PATH, TestUtils } from "./utils/test-helpers.js";

// Register helpers globally for use in tests without imports
(global as any).TEST_USER_ID = TEST_USER_ID;
(global as any).TEST_WORKFLOWS_PATH = TEST_WORKFLOWS_PATH;
(global as any).TestUtils = TestUtils;

// Shared JSON workflow fixtures live in tests/workflows/; suites own their per-test setup.
