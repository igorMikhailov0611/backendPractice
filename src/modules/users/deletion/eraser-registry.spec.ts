import { EraserRegistry } from './eraser-registry';
import type { UserDataEraser } from './user-data-eraser';

const eraser = (name: string): UserDataEraser => ({
  name,
  erase: jest.fn(),
});

describe('EraserRegistry (deletion doc 1.6: readiness needs every required eraser)', () => {
  it('ready when every required eraser is registered; keeps registration order', () => {
    const list = [
      eraser('profile_photo'),
      eraser('login_failures'),
      eraser('transformations'),
      eraser('extra'),
    ];
    const registry = new EraserRegistry(list);
    expect(registry.ready).toBe(true);
    expect(registry.missing).toEqual([]);
    expect(registry.erasers.map((e) => e.name)).toEqual([
      'profile_photo',
      'login_failures',
      'transformations',
      'extra',
    ]);
  });

  it('not ready with an empty registry', () => {
    const registry = new EraserRegistry([]);
    expect(registry.ready).toBe(false);
    expect(registry.missing).toEqual([
      'profile_photo',
      'login_failures',
      'transformations',
    ]);
  });

  it('not ready when a required eraser is missing, even if others exist', () => {
    const registry = new EraserRegistry([
      eraser('profile_photo'),
      eraser('something_else'),
    ]);
    expect(registry.ready).toBe(false);
    expect(registry.missing).toEqual(['login_failures', 'transformations']);
  });
});
