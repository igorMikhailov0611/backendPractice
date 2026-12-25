/**
 * Does any JSON object in `json` repeat a key? (update doc 1.3.1: "a repeated key in JSON … yield 400")
 *
 * WHY a scanner: `JSON.parse('{"a":1,"a":2}')` is `{a: 2}`: the first value is silently dropped, so
 * after parsing the duplicate is invisible. Two parsers that disagree on which copy wins (a proxy or
 * WAF that checks the first, the app that uses the last) is a known way to smuggle a value past a check.
 *
 * Precondition: `json` already parsed successfully (Fastify did it), so the scanner never has to
 * report a syntax error: it only tracks strings, nesting and commas.
 *
 * Keys are compared AFTER unescaping: `"display\u004eame"` is the same key as `"displayName"` for
 * JSON.parse, so it must be the same key here too.
 */
export function hasDuplicateJsonKey(json: string): boolean {
  // One entry per open container: the keys seen so far for an object, `null` for an array.
  const stack: (Set<string> | null)[] = [];
  // The next string is a key: right after `{`, or after `,` inside an object.
  let expectKey = false;

  for (let i = 0; i < json.length; i++) {
    const char = json[i];

    if (char === '"') {
      const end = endOfString(json, i);
      if (expectKey) {
        const key = JSON.parse(json.slice(i, end + 1)) as string;
        const keys = stack[stack.length - 1] as Set<string>;
        if (keys.has(key)) {
          return true;
        }
        keys.add(key);
        expectKey = false;
      }
      i = end; // skip the string: `{`, `,` or `"` inside it are text, not structure
    } else if (char === '{') {
      stack.push(new Set());
      expectKey = true;
    } else if (char === '[') {
      stack.push(null);
      expectKey = false;
    } else if (char === '}' || char === ']') {
      stack.pop();
      expectKey = false;
    } else if (char === ',') {
      expectKey = stack[stack.length - 1] instanceof Set;
    }
  }
  return false;
}

/** Index of the closing quote of the string that opens at `start`. `\` escapes exactly one char. */
function endOfString(json: string, start: number): number {
  let i = start + 1;
  while (json[i] !== '"') {
    i += json[i] === '\\' ? 2 : 1;
  }
  return i;
}
