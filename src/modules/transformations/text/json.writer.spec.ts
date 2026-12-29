import { PassThrough } from 'node:stream';
import { text } from 'node:stream/consumers';

import { jsonWriter } from './json.writer';

/** Trees reach this writer from YAML and XML (steps B2, B3). */
describe('jsonWriter with a tree', () => {
  it('writes a bigint as a plain number', async () => {
    const output = new PassThrough();
    const written = text(output);
    await jsonWriter.write(
      { kind: 'tree', value: { id: 12345678901234567890n, list: [1, null] } },
      output,
    );
    expect(await written).toBe('{"id":12345678901234567890,"list":[1,null]}');
  });
});
