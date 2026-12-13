// Stand-in for react-native in tests (vitest.config.ts aliases the module here).

type Listener = (state: string) => void;
const listeners = new Set<Listener>();

export const Platform: {
  OS: string;
  Version: number | string;
  constants: Record<string, unknown>;
  isPad?: boolean;
  isTV?: boolean;
} = {
  OS: 'android',
  Version: 35,
  constants: { Release: '15', Model: 'Pixel 8', uiMode: 'normal' },
};

export const Dimensions = {
  get: (_dim: string) => ({ width: 411.4, height: 914.3, scale: 2.625, fontScale: 1 }),
};

export interface NativeEventSubscription {
  remove(): void;
}

export const AppState = {
  currentState: 'active',
  addEventListener(_type: 'change', listener: Listener): NativeEventSubscription {
    listeners.add(listener);
    return { remove: () => listeners.delete(listener) };
  },
  /** Test helper: emits a state change. */
  emit(state: string): void {
    for (const l of listeners) l(state);
  },
  listenerCount: () => listeners.size,
};
