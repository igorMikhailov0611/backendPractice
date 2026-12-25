import { hasDuplicateJsonKey } from './duplicate-json-keys';

describe('hasDuplicateJsonKey', () => {
  describe('no duplicates', () => {
    it.each([
      ['empty object', '{}'],
      ['flat', '{"displayName":"a","email":"b@c.d"}'],
      ['whitespace everywhere', ' { "a" : 1 ,\n "b" : 2 } '],
      ['same key in sibling objects', '[{"a":1},{"a":2}]'],
      ['same key at different depths', '{"a":{"a":1}}'],
      ['a key-like string as a VALUE', '{"a":"a","b":"a"}'],
      ['array values are not keys', '{"a":["a","a"]}'],
      ['primitives', '"text"'],
      ['null', 'null'],
    ])('%s', (_, json) => {
      expect(hasDuplicateJsonKey(json)).toBe(false);
    });

    it('structure characters inside strings are text', () => {
      expect(hasDuplicateJsonKey('{"a":"{\\"a\\":1,","b":"},[,"}')).toBe(false);
    });

    it('an escaped backslash before the closing quote ends the string', () => {
      expect(hasDuplicateJsonKey('{"a":"x\\\\","b":1}')).toBe(false);
    });
  });

  describe('duplicates', () => {
    it.each([
      ['flat', '{"displayName":"a","displayName":"b"}'],
      ['same value both times', '{"a":1,"a":1}'],
      ['null then string', '{"displayName":null,"displayName":"x"}'],
      ['nested object', '{"x":{"a":1,"a":2}}'],
      ['object inside an array', '[1,{"a":1,"b":2,"a":3}]'],
      ['after a nested value', '{"a":{"b":1},"a":2}'],
      ['whitespace around', '{ "a" : 1 , "a" : 2 }'],
    ])('%s', (_, json) => {
      expect(hasDuplicateJsonKey(json)).toBe(true);
    });

    it('compares keys after unescaping (\\u004e is "N")', () => {
      expect(
        hasDuplicateJsonKey('{"displayName":"a","display\\u004eame":"b"}'),
      ).toBe(true);
    });
  });
});
