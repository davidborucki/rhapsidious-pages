const test = require('node:test');
const assert = require('node:assert/strict');
const rules = require('../signup-requirements.js');
test('password messages use everyday language', () => {
  assert.equal(rules.requirements('password', '').find(r => r.id === 'password-length').text, '8–72 characters');
  assert.equal(rules.requirements('password', 'x'.repeat(73)).find(r => r.id === 'password-length').text, '8–72 characters');
  for (const value of ['', 'Test!._-123', '😀'.repeat(19)]) {
    for (const rule of rules.requirements('password', value)) assert.doesNotMatch(rule.text, /bytes|UTF-8/i);
  }
});
test('untouched, invalid, valid and cleared-after-edit states', () => {
  assert.equal(rules.state(false, false), 'untouched');
  assert.equal(rules.state(false, true), 'valid');
  assert.equal(rules.state(true, false), 'invalid');
  assert.equal(rules.state(true, true), 'valid');
  assert.equal(rules.valid('password', ''), false);
});
test('password symbols including ! are allowed; username rules are unchanged', () => {
  for (const value of ['Hello!._-123', '!!!!!!!!']) assert.equal(rules.valid('password', value), true);
  assert.equal(rules.valid('username', 'test._-123'), true);
  assert.equal(rules.valid('username', 'test!123'), false);
});
test('password character boundaries and required symbols match the backend', () => {
  for (const value of ['abcdef!', '        ', 'abcdefgh', 'abcdefgh@', 'x'.repeat(72) + '!', '😀'.repeat(72) + '!']) assert.equal(rules.valid('password', value), false);
  for (const value of ['x'.repeat(71) + '!', '😀'.repeat(71) + '!', 'é'.repeat(71) + '!']) assert.equal(rules.valid('password', value), true);
  for (const symbol of '!._-$&#') assert.equal(rules.valid('password', 'abcdefg' + symbol), true);
});
test('email, age and agreement requirements', () => {
  assert.equal(rules.valid('gender', ''), true);
  assert.equal(rules.valid('gender', 'FEMALE'), true);
  for (const value of ['', 'a@', 'a@@example.com', 'a b@example.com']) assert.equal(rules.valid('email', value), false);
  assert.equal(rules.valid('email', 'person+test@example.com'), true);
  const now = new Date('2026-11-25T12:00:00Z');
  for (const value of ['', '2020-01-01', '2013-11-26', '2013-02-30']) assert.equal(rules.requirements('dob', value, now)[0].meets, false);
  assert.equal(rules.requirements('dob', '2013-11-25', now)[0].meets, true);
  assert.equal(rules.valid('agreement', false), false);
  assert.equal(rules.valid('agreement', true), true);
});

test("email boundaries, Unicode and leap days agree with registration", () => {
  assert.equal(rules.valid("email", "x@example..org"), false);
  assert.equal(rules.valid("email", "x".repeat(250) + "@a.b"), true);
  assert.equal(rules.valid("email", "x".repeat(251) + "@a.b"), false);
  assert.equal(rules.valid("username", "a".repeat(32)), true);
  assert.equal(rules.valid("username", "a".repeat(33)), false);
  assert.equal(rules.valid("gender", "other-value"), false);
  assert.equal(rules.valid("password", "e\u0301".repeat(4)+"!"), true);
  assert.equal(rules.requirements("dob", "2012-02-29",new Date("2025-02-28T23:59:59Z"))[0].meets,false);
  assert.equal(rules.requirements("dob", "2012-02-29",new Date("2025-03-01T00:00:00Z"))[0].meets,true);
});
