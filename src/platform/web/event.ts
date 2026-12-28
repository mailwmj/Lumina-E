// There is no native event source in a browser.
export async function listen<T>(_event: string, _handler: (event: { payload: T }) => void, _options?: { target?: string }) {
  return () => undefined;
}
