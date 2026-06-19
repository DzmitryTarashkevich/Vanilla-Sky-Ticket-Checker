#!/usr/bin/env node

const { CITIES } = require('../src/constants');
const { toUSDate, formatDateSafe, convertDateFormat } = require('../src/dateUtils');
const { extractCookies } = require('../src/httpUtils');
const TicketChecker = require('../src/ticketChecker');

let failed = 0;

function assert(label, actual, expected) {
  if (actual === expected) {
    console.log(`  ✅ ${label}`);
  } else {
    console.log(`  ❌ ${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    failed++;
  }
}

console.log('Running tests for Vanilla Sky Checker...\n');

// Test 1: Constants
console.log('Test 1: Constants');
assert('Cities loaded', Object.keys(CITIES).length > 0, true);
assert('Tbilisi ID', CITIES.Tbilisi, '1');

// Test 2: Date utils
console.log('\nTest 2: Date utilities');
const testDate = new Date('2023-05-15');
assert('toUSDate', toUSDate(testDate), '05/15/2023');
assert('formatDateSafe', formatDateSafe(testDate), '2023-05-15');
assert('convertDateFormat', convertDateFormat('05/15/2023'), '2023-05-15');

// Test 3: HTTP utils
console.log('\nTest 3: HTTP utilities');
const mockHeaders = {
  raw: () => ({ 'set-cookie': ['session=abc123; Path=/'] })
};
const cookies = extractCookies(mockHeaders);
assert('extractCookies', cookies, 'session=abc123');

// Test 4: TicketChecker instantiation
console.log('\nTest 4: TicketChecker');
try {
  const checker = new TicketChecker();
  assert('Constructor', !!checker, true);
  assert('getCities static method', typeof TicketChecker.getCities, 'function');
  assert('Cities data', Object.keys(TicketChecker.getCities()).length > 0, true);
} catch (error) {
  console.log(`  ❌ Constructor threw: ${error.message}`);
  failed++;
}

console.log(`\n${failed === 0 ? '✅ All tests passed' : `❌ ${failed} test(s) failed`}`);
process.exit(failed > 0 ? 1 : 0);
